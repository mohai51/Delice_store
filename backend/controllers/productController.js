const Product = require('../models/Product');
const { memoryStore, isConnected } = require('../config/db');

// Fallback seed products matching prompt & Brand Book
const DEFAULT_PRODUCTS = [
  {
    id: 'delice-bloom',
    name: 'DÉLICE BLOOM',
    tagline: 'Sweet, Soft & Romantic',
    volume: '30ml',
    originalPrice: 850,
    price: 799,
    cogs: 320,
    description: 'A sweet, soft fragrance for everyday use and formal occasions.',
    occasions: ['Everyday use', 'University', 'Formal occasions', 'Daytime outings'],
    mood: 'romantic',
    image: '/assets/images/uploads/delice_Bottle-1_1794420148574.png',
    images: [
      '/assets/images/uploads/delice_Bottle-1_1794420148574.png',
      '/assets/images/bloom-box.svg',
      '/assets/images/bloom.svg',
      '/assets/images/uploads/delice_DLICE_MysteryinBurgundyLight_1794416616204.png'
    ],
    stock: 120,
    isActive: true,
    badge: 'Opening Offer'
  },
  {
    id: 'delice-momentum',
    name: 'DÉLICE MOMENTUM',
    tagline: 'Bold, Strong & Resilient',
    volume: '30ml',
    originalPrice: 850,
    price: 799,
    cogs: 320,
    description: 'A bold, strong fragrance for busy days, outdoor activities, demanding workdays, and situations involving heat, traffic, and movement.',
    occasions: ['Busy schedules', 'Outdoor activities', 'Workdays', 'Active lifestyles'],
    mood: 'energetic',
    image: '/assets/images/uploads/delice_Bottle-2_1794420107446.png',
    images: [
      '/assets/images/uploads/delice_Bottle-2_1794420107446.png',
      '/assets/images/momentum-box.svg',
      '/assets/images/momentum.svg',
      '/assets/images/uploads/delice_DLICEinburgundyshadows_1794416567005.png'
    ],
    stock: 100,
    isActive: true,
    badge: 'Opening Offer'
  },
  {
    id: 'delice-enigma',
    name: 'DÉLICE ENIGMA',
    tagline: 'Sophisticated & Intimate',
    volume: '30ml',
    originalPrice: 850,
    price: 799,
    cogs: 320,
    description: 'A sophisticated fragrance for evenings, romantic occasions, dates, and formal events.',
    occasions: ['Evening occasions', 'Dates', 'Romantic moments', 'Formal events'],
    mood: 'evening',
    image: '/assets/images/uploads/delice_Bottle-3_1794420022409.png',
    images: [
      '/assets/images/uploads/delice_Bottle-3_1794420022409.png',
      '/assets/images/enigma-box.svg',
      '/assets/images/enigma.svg',
      '/assets/images/uploads/delice_DLICE_MysteryinBurgundyShadows_1794416637826.png'
    ],
    stock: 90,
    isActive: true,
    badge: 'Opening Offer'
  }
];

/**
 * Get all active products
 */
exports.getAllProducts = async (req, res) => {
  try {
    if (isConnected()) {
      let products = await Product.find({ isActive: true });
      if (!products || products.length === 0) {
        const totalCount = await Product.countDocuments();
        if (totalCount === 0) {
          await Product.insertMany(DEFAULT_PRODUCTS);
          products = await Product.find({ isActive: true });
        }
      }
      if (products && products.length > 0) {
        // Auto-heal images array if empty on older MongoDB Atlas records
        for (const p of products) {
          if (!p.images || p.images.length === 0) {
            const def = DEFAULT_PRODUCTS.find(d => d.id === p.id);
            if (def && def.images) {
              p.images = def.images;
              await Product.updateOne({ _id: p._id }, { $set: { images: def.images } });
            }
          }
        }
        return res.json(products);
      }
    }
    const mem = memoryStore.products.filter(p => p.isActive !== false);
    res.json(mem.length ? mem : DEFAULT_PRODUCTS);
  } catch (err) {
    res.json(DEFAULT_PRODUCTS);
  }
};

/**
 * Get all products for Admin (Enriched with soldCount from active orders)
 */
exports.getAdminProducts = async (req, res) => {
  try {
    let products = [];
    const Order = require('../models/Order');
    let activeOrders = null;

    if (isConnected()) {
      const [dbProducts, dbOrders] = await Promise.all([
        Product.find().sort({ createdAt: -1 }).lean(),
        Order.find({ orderStatus: { $ne: 'cancelled' } }).select('items.productId items.id items.quantity').lean().catch(() => [])
      ]);
      products = dbProducts;
      activeOrders = dbOrders;

      if (!products || products.length === 0) {
        const totalCount = await Product.countDocuments();
        if (totalCount === 0) {
          const inserted = await Product.insertMany(DEFAULT_PRODUCTS);
          products = inserted.map(p => (p.toObject ? p.toObject() : p));
        }
      }
      if (products && products.length > 0) {
        // Auto-heal images array if empty on older MongoDB Atlas records
        for (const p of products) {
          if (!p.images || p.images.length === 0) {
            const def = DEFAULT_PRODUCTS.find(d => d.id === p.id);
            if (def && def.images) {
              p.images = def.images;
              await Product.updateOne({ _id: p._id }, { $set: { images: def.images } });
            }
          }
        }
      }
    }

    if (!products || products.length === 0) {
      products = memoryStore.products.length ? memoryStore.products : DEFAULT_PRODUCTS;
    }

    // Calculate total sold quantities from non-cancelled orders
    const soldCounts = {};
    try {
      const ordersList = activeOrders !== null
        ? activeOrders
        : (memoryStore.orders || []).filter(o => o.orderStatus !== 'cancelled');
      ordersList.forEach(o => {
        (o.items || []).forEach(item => {
          const pid = (item.productId || item.id || '').toLowerCase();
          if (pid) soldCounts[pid] = (soldCounts[pid] || 0) + (Number(item.quantity) || 1);
        });
      });
    } catch (e) {
      console.warn('Could not aggregate sold counts:', e.message);
    }

    const enrichedProducts = products.map(p => {
      const plain = (typeof p.toObject === 'function') ? p.toObject() : { ...p };
      plain.soldCount = soldCounts[plain.id] || 0;
      return plain;
    });

    res.json(enrichedProducts);
  } catch (err) {
    res.json(DEFAULT_PRODUCTS);
  }
};

/**
 * Get product by ID
 */
exports.getProductById = async (req, res) => {
  try {
    const { id } = req.params;
    let product = null;
    if (isConnected()) {
      product = await Product.findOne({ id: id.toLowerCase() });
      if (product && (!product.images || product.images.length === 0)) {
        const def = DEFAULT_PRODUCTS.find(d => d.id === product.id);
        if (def && def.images) {
          product.images = def.images;
          await Product.updateOne({ _id: product._id }, { $set: { images: def.images } });
        }
      }
    }
    if (!product) {
      product = (memoryStore.products.length ? memoryStore.products : DEFAULT_PRODUCTS).find(p => p.id === id.toLowerCase());
    }
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' });
    }
    res.json(product);
  } catch (err) {
    const p = DEFAULT_PRODUCTS.find(p => p.id === req.params.id.toLowerCase());
    if (p) return res.json(p);
    res.status(404).json({ success: false, error: 'Product not found.' });
  }
};

/**
 * Create new product (Admin)
 */
exports.createProduct = async (req, res, next) => {
  try {
    const { id, name, tagline, volume, originalPrice, price, cogs, description, occasions, tags, mood, image, images, stock, badge } = req.body;

    if (!id || !name || !description || price === undefined) {
      return res.status(400).json({ success: false, error: 'Please provide ID, Name, Description and Price.' });
    }

    const imgs = Array.isArray(images) && images.length > 0 
      ? images.filter(Boolean) 
      : (image ? [image] : ['/assets/images/bloom.svg']);

    const occasionList = occasions || tags;

    const prodData = {
      id: id.toLowerCase().trim(),
      name: name.trim(),
      tagline: tagline ? tagline.trim() : '',
      volume: volume || '30ml',
      originalPrice: Number(originalPrice) || 850,
      price: Number(price),
      cogs: Number(cogs) || 320,
      description: description.trim(),
      occasions: Array.isArray(occasionList) ? occasionList : (occasionList ? occasionList.split(',').map(s => s.trim()).filter(Boolean) : []),
      mood: mood || 'general',
      image: imgs[0] || image || '/assets/images/bloom.svg',
      images: imgs,
      stock: Number(stock) || 100,
      badge: badge || 'Opening Offer',
      isActive: true
    };

    let product;
    if (isConnected()) {
      try {
        product = await Product.findOneAndUpdate(
          { id: prodData.id },
          { $set: prodData },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        );
      } catch (e) {
        product = prodData;
        const existingIdx = memoryStore.products.findIndex(p => p.id === prodData.id);
        if (existingIdx > -1) memoryStore.products[existingIdx] = prodData;
        else memoryStore.products.push(product);
      }
    } else {
      product = prodData;
      const existingIdx = memoryStore.products.findIndex(p => p.id === prodData.id);
      if (existingIdx > -1) memoryStore.products[existingIdx] = prodData;
      else memoryStore.products.push(product);
    }

    res.status(201).json({ success: true, product });
  } catch (err) {
    next(err);
  }
};

/**
 * Update product (Admin)
 */
exports.updateProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    let updateData = { ...req.body };
    delete updateData._id;
    delete updateData.__v;
    delete updateData.createdAt;
    delete updateData.updatedAt;

    if (updateData.tags && !updateData.occasions) {
      updateData.occasions = updateData.tags;
    }
    if (typeof updateData.occasions === 'string') {
      updateData.occasions = updateData.occasions.split(',').map(s => s.trim()).filter(Boolean);
    }
    if (Array.isArray(updateData.images)) {
      updateData.images = updateData.images.map(s => String(s || '').trim()).filter(Boolean);
      if (updateData.images.length > 0) {
        updateData.image = updateData.images[0];
      } else if (updateData.image) {
        updateData.image = String(updateData.image).trim();
        updateData.images = [updateData.image];
      }
    } else if (updateData.image) {
      updateData.image = String(updateData.image).trim();
      updateData.images = [updateData.image];
    }

    if (updateData.stock !== undefined) {
      updateData.stock = Math.max(0, parseInt(updateData.stock, 10) || 0);
    }

    let product = null;

    if (isConnected()) {
      try {
        const mongoose = require('mongoose');
        const normalizedId = id.toLowerCase();
        const filter = mongoose.Types.ObjectId.isValid(id)
          ? { $or: [{ id: normalizedId }, { _id: id }] }
          : { id: normalizedId };
        product = await Product.findOneAndUpdate(filter, { $set: updateData }, { new: true, runValidators: true });

        // Upsert default/new product by slug if DB wasn't seeded yet
        if (!product && !mongoose.Types.ObjectId.isValid(id)) {
          const def = DEFAULT_PRODUCTS.find(d => d.id === normalizedId) || {};
          const merged = { ...def, ...updateData, id: normalizedId };
          delete merged._id;
          if (merged.name && merged.description) {
            product = await Product.findOneAndUpdate(
              { id: normalizedId },
              { $set: merged },
              { upsert: true, new: true, setDefaultsOnInsert: true }
            );
          }
        }
      } catch (e) {
        console.error('Error in Product.findOneAndUpdate:', e);
      }
    }

    if (!product) {
      const idx = (memoryStore.products.length ? memoryStore.products : DEFAULT_PRODUCTS).findIndex(p => p.id === id.toLowerCase() || String(p._id) === String(id));
      if (idx > -1) {
        if (!memoryStore.products.length) memoryStore.products = JSON.parse(JSON.stringify(DEFAULT_PRODUCTS));
        memoryStore.products[idx] = { ...memoryStore.products[idx], ...updateData };
        product = memoryStore.products[idx];
      }
    } else if (memoryStore.products && memoryStore.products.length) {
      const idx = memoryStore.products.findIndex(p => p.id === id.toLowerCase() || String(p._id) === String(id));
      if (idx > -1) {
        memoryStore.products[idx] = { ...memoryStore.products[idx], ...updateData };
      }
    }

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found.' });
    }

    res.json({ success: true, product });
  } catch (err) {
    next(err);
  }
};

/**
 * Delete product (Admin)
 */
exports.deleteProduct = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (isConnected()) {
      try {
        const mongoose = require('mongoose');
        const filter = mongoose.Types.ObjectId.isValid(id)
          ? { $or: [{ id: id.toLowerCase() }, { _id: id }] }
          : { id: id.toLowerCase() };
        await Product.deleteOne(filter);
      } catch (e) {}
    }
    memoryStore.products = memoryStore.products.filter(p => p.id !== id.toLowerCase() && p._id !== id);
    res.json({ success: true, message: 'Product deleted successfully.' });
  } catch (err) {
    next(err);
  }
};

module.exports.DEFAULT_PRODUCTS = DEFAULT_PRODUCTS;
