const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');
const { protectAdmin } = require('../middleware/authMiddleware');
const connectDB = require('../config/db');
const { memoryStore, isConnected } = connectDB;
const UploadedImage = require('../models/UploadedImage');

let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('[Upload] sharp unavailable, storing uploaded buffers as-is:', err.message);
}

const uploadDir = path.join(__dirname, '..', '..', 'frontend', 'assets', 'images', 'uploads');

const fileFilter = (req, file, cb) => {
  const allowed = /jpeg|jpg|png|webp|svg|gif|avif|bmp/;
  const ext = allowed.test(path.extname(file.originalname || '').toLowerCase());
  const mime = allowed.test(file.mimetype || '');
  if (ext || mime) {
    cb(null, true);
  } else {
    cb(new Error('Only image files (PNG, JPG, WEBP, SVG, GIF) are allowed!'));
  }
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter
});

/**
 * Upload single image (Admin only)
 * Optimizes raster images with sharp, stores in MongoDB so uploads persist on serverless (Vercel) and localhost;
 * falls back to memoryStore / local disk / compact base64 URI when DB is offline.
 * POST /api/upload
 */
router.post('/', protectAdmin, (req, res) => {
  upload.single('image')(req, res, async (err) => {
    if (err) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'Image file is too large (max 10 MB). Please upload a smaller image.'
        : (err.message || 'Image upload failed.');
      return res.status(status).json({ success: false, error: message });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, error: 'No image file uploaded.' });
    }

    const origExt = path.extname(req.file.originalname || '').toLowerCase() || '.png';
    const cleanBase = path.basename(req.file.originalname || 'upload', origExt).replace(/[^a-zA-Z0-9_-]/g, '');
    const isSvg = origExt === '.svg' || req.file.mimetype === 'image/svg+xml';
    const isGif = origExt === '.gif' || req.file.mimetype === 'image/gif';

    let finalBuffer = req.file.buffer;
    let finalContentType = req.file.mimetype || 'image/png';
    let finalExt = origExt;

    if (!isSvg && !isGif && sharp) {
      try {
        finalBuffer = await sharp(req.file.buffer)
          .rotate()
          .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 84 })
          .toBuffer();
        finalContentType = 'image/webp';
        finalExt = '.webp';
      } catch (sharpErr) {
        console.warn('[Upload] Sharp optimization skipped:', sharpErr.message);
      }
    }

    const filename = `delice_${cleanBase || 'upload'}_${Date.now()}${finalExt}`;

    if (!isConnected()) {
      try { await connectDB(); } catch (e) {}
    }

    if (isConnected()) {
      try {
        const saved = await UploadedImage.create({
          filename,
          contentType: finalContentType,
          data: finalBuffer,
          size: finalBuffer.length
        });
        return res.json({
          success: true,
          url: `/api/upload/${saved._id}`,
          filename,
          size: finalBuffer.length
        });
      } catch (dbErr) {
        console.error('[Upload DB Save Error]', dbErr.message);
        if (process.env.VERCEL) {
          return res.status(503).json({
            success: false,
            error: `Could not persist image to database (${dbErr.message}). Please try again.`
          });
        }
      }
    } else if (process.env.VERCEL) {
      return res.status(503).json({
        success: false,
        error: 'Database connection is unavailable right now. Please try uploading again in a moment.'
      });
    }

    // Offline / local fallback
    const memId = crypto.randomBytes(12).toString('hex');
    if (!Array.isArray(memoryStore.images)) memoryStore.images = [];
    memoryStore.images.push({
      _id: memId,
      filename,
      contentType: finalContentType,
      data: finalBuffer,
      size: finalBuffer.length
    });

    if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
      try {
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }
        fs.writeFileSync(path.join(uploadDir, filename), finalBuffer);
        return res.json({
          success: true,
          url: `/assets/images/uploads/${filename}`,
          filename,
          size: finalBuffer.length
        });
      } catch (fsErr) {}
    }

    return res.json({
      success: true,
      url: `/api/upload/${memId}`,
      filename,
      size: finalBuffer.length
    });
  });
});

/**
 * Serve uploaded image from MongoDB (or memoryStore fallback)
 * GET /api/upload/:id
 */
router.get('/:id', async (req, res) => {
  try {
    const cleanId = String(req.params.id || '').trim().replace(/\.[a-z0-9]+$/i, '');
    let imageDoc = null;

    if (!isConnected()) {
      try { await connectDB(); } catch (e) {}
    }

    if (isConnected() && mongoose.Types.ObjectId.isValid(cleanId)) {
      imageDoc = await UploadedImage.findById(cleanId).lean();
    }

    if (!imageDoc && Array.isArray(memoryStore.images)) {
      imageDoc = memoryStore.images.find((img) => String(img._id) === cleanId);
    }

    if (!imageDoc || !imageDoc.data) {
      return res.status(404).json({ success: false, error: 'Image not found.' });
    }

    const etag = `"delice-img-${cleanId}"`;
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    const buf = Buffer.isBuffer(imageDoc.data) ? imageDoc.data : Buffer.from(imageDoc.data.buffer || imageDoc.data);
    res.setHeader('Content-Type', imageDoc.contentType || 'image/png');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('ETag', etag);
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to load image.' });
  }
});

module.exports = router;
