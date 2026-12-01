const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const mongoose = require('mongoose');
const { protectAdmin } = require('../middleware/authMiddleware');
const { isConnected } = require('../config/db');
const UploadedImage = require('../models/UploadedImage');

const uploadDir = path.join(__dirname, '..', '..', 'frontend', 'assets', 'images', 'uploads');

const fileFilter = (req, file, cb) => {
  const allowed = /jpeg|jpg|png|webp|svg|gif/;
  const ext = allowed.test(path.extname(file.originalname).toLowerCase());
  const mime = allowed.test(file.mimetype);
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
 * Stores in MongoDB so uploads persist on serverless (Vercel) and localhost;
 * falls back to local disk or base64 data URI when DB is offline.
 * POST /api/upload
 */
router.post('/', protectAdmin, (req, res) => {
  upload.single('image')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message || 'Image upload failed.' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No image file uploaded.' });
    }

    const ext = path.extname(req.file.originalname).toLowerCase() || '.png';
    const cleanBase = path.basename(req.file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '');
    const filename = `delice_${cleanBase || 'upload'}_${Date.now()}${ext}`;
    const contentType = req.file.mimetype || 'image/png';

    if (isConnected()) {
      try {
        const saved = await UploadedImage.create({
          filename,
          contentType,
          data: req.file.buffer,
          size: req.file.size
        });
        return res.json({
          success: true,
          url: `/api/upload/${saved._id}`,
          filename,
          size: req.file.size
        });
      } catch (dbErr) {
        console.error('[Upload DB Save Error]', dbErr.message);
      }
    }

    // Offline / local fallback
    try {
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      fs.writeFileSync(path.join(uploadDir, filename), req.file.buffer);
      return res.json({
        success: true,
        url: `/assets/images/uploads/${filename}`,
        filename,
        size: req.file.size
      });
    } catch (fsErr) {
      // Read-only filesystem fallback (e.g. serverless without DB)
      const dataUrl = `data:${contentType};base64,${req.file.buffer.toString('base64')}`;
      return res.json({
        success: true,
        url: dataUrl,
        filename,
        size: req.file.size
      });
    }
  });
});

/**
 * Serve uploaded image from MongoDB
 * GET /api/upload/:id
 */
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !isConnected()) {
      return res.status(404).json({ success: false, error: 'Image not found.' });
    }

    const imageDoc = await UploadedImage.findById(id).lean();
    if (!imageDoc || !imageDoc.data) {
      return res.status(404).json({ success: false, error: 'Image not found.' });
    }

    const buf = Buffer.isBuffer(imageDoc.data) ? imageDoc.data : Buffer.from(imageDoc.data.buffer || imageDoc.data);
    res.setHeader('Content-Type', imageDoc.contentType || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to load image.' });
  }
});

module.exports = router;
