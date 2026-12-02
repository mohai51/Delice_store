const errorHandler = (err, req, res, next) => {
  console.error('[Error Occurred]', err.stack || err.message);

  let statusCode = err.statusCode || err.status || (res.statusCode === 200 ? 500 : res.statusCode);
  let message = err.message || 'Internal Server Error';

  if (err.code === 'LIMIT_FILE_SIZE' || err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Uploaded payload is too large. Please use a smaller image.';
  }

  res.status(statusCode).json({
    success: false,
    error: message,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
};

module.exports = errorHandler;
