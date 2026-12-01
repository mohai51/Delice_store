const mongoose = require('mongoose');

const uploadedImageSchema = new mongoose.Schema({
  filename: {
    type: String,
    required: true,
    trim: true
  },
  contentType: {
    type: String,
    required: true,
    default: 'image/png'
  },
  data: {
    type: Buffer,
    required: true
  },
  size: {
    type: Number,
    required: true
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('UploadedImage', uploadedImageSchema);
