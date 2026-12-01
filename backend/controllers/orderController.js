const Order = require('../models/Order');
const Product = require('../models/Product');
const Setting = require('../models/Setting');
const financialService = require('../services/financialService');
const deliceProfitService = require('../services/deliceProfitService');
const DeliceProfitAllocation = require('../models/DeliceProfitAllocation');
const { memoryStore, isConnected } = require('../config/db');

const CATALOG_PRICES = {
  'delice-bloom': { name: 'DÉLICE BLOOM', price: 799, originalPrice: 850, cogs: 320, volume: '30ml' },
  'delice-momentum': { name: 'DÉLICE MOMENTUM', price: 799, originalPrice: 850, cogs: 320, volume: '30ml' },
  'delice-enigma': { name: 'DÉLICE ENIGMA', price: 799, originalPrice: 850, cogs: 320, volume: '30ml' }
};

function maskPhoneNumber(phone) {
  if (!phone || typeof phone !== 'string') return '';
  const clean = phone.trim();
  if (clean.length < 7) return '***';
  return clean.slice(0, 3) + '*****' + clean.slice(-3);
}

/**
 * Create Order with Bangladesh Payment Architecture
 * Supports:
 * 1. 100% Online Payment via bKash / Nagad Send Money to 01731101780
 * 2. Cash on Delivery (Delivery charge ৳60/৳120 paid in advance via bKash/Nagad)
 * POST /api/orders
 */
exports.createOrder = async (req, res, next) => {
  try {
    // 1. Honeypot Protection (Invisible anti-bot trap: blocks bots instantly with 0ms DB overhead)
    if (req.body.website_url_hp || req.body.hp_verification) {
      console.warn('[Bot Honeypot Triggered] Blocked automated bot spam submission.');
      return res.status(400).json({
        success: false,
        error: 'Automated request detected and blocked.'
      });
    }

    // 2. Invisible Bot Timing Shield (Sub-human instant form submissions blocked)
    if (req.body._loadTimestamp && typeof req.body._loadTimestamp === 'number') {
      const elapsed = Date.now() - req.body._loadTimestamp;
      if (elapsed < 1200 && process.env.NODE_ENV !== 'test') {
        console.warn(`[Bot Timing Triggered] Form submitted in ${elapsed}ms (sub-human). Blocked.`);
        return res.status(400).json({
          success: false,
          error: 'Please take a moment to review and complete your order details.'
        });
      }
    }

    // 3. Ensure database connection is active (vital for Vercel serverless cold starts)
    if (!isConnected()) {
      try {
        const connectDB = require('../config/db');
        await connectDB();
      } catch (_) {}
    }
    if (process.env.NODE_ENV === 'production' && !isConnected()) {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again in a moment.'
      });
    }

    const { customer, deliveryArea, deliveryHub, items, paymentMethod, paymentProvider, senderNumber, transactionId } = req.body;

    // 1. Validate Customer Info
    if (!customer || !customer.fullName || !customer.phone || !customer.district || !customer.address) {
      return res.status(400).json({
        success: false,
        error: 'Please provide full recipient name, mobile number, district, and detailed address.'
      });
    }

    const cleanedPhone = customer.phone.replace(/[\s-]/g, '');
    if (!/^01[3-9]\d{8}$/.test(cleanedPhone)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid 11-digit Bangladeshi mobile number (e.g. 01712345678).'
      });
    }

    // Phone Rapid-Spam Guard (Blocks bot scripts looping on identical mobile number)
    if (cleanedPhone && process.env.NODE_ENV !== 'test') {
      const recentWindow = new Date(Date.now() - 45 * 1000);
      let recentOrderSamePhone = null;
      if (isConnected()) {
        try {
          recentOrderSamePhone = await Order.findOne({
            'customer.phone': cleanedPhone,
            createdAt: { $gte: recentWindow }
          });
        } catch (_) {}
      } else if (memoryStore.orders) {
        recentOrderSamePhone = memoryStore.orders.find(o => 
          o.customer?.phone === cleanedPhone && 
          new Date(o.createdAt).getTime() >= recentWindow.getTime()
        );
      }
      if (recentOrderSamePhone) {
        return res.status(429).json({
          success: false,
          error: 'An order was just submitted with this mobile number. Please wait 45 seconds before placing another order.'
        });
      }
    }

    // 2. Validate Payment Details & Campus Delivery Hub
    const VALID_CAMPUS_HUBS = ['UIU', 'NSU', 'IUB', 'AIUB', 'BRACU', 'EWU'];
    let chosenHub = (deliveryHub && typeof deliveryHub === 'string') ? deliveryHub.trim().toUpperCase() : '';
    const customerDist = (customer.district || '').trim().toLowerCase();
    const isDhaka = (customerDist === 'dhaka');

    let isCampusHub = false;
    // Campus Hub free delivery (৳0) is strictly for Dhaka campus locations
    if (isDhaka) {
      const isExplicitCampusArea = (deliveryArea === 'campusHub');
      const isHubTrx = Boolean(transactionId && (transactionId.toUpperCase().startsWith('HUB-COD-') || transactionId.toUpperCase().startsWith('CAMPUS-COD-')));
      const isHandCashProvider = (paymentProvider === 'hand_cash');

      // Auto-detect hub if client passed it in address or notes
      if (!chosenHub) {
        const combinedText = `${customer.address || ''} ${customer.orderNotes || ''}`.toUpperCase();
        const matched = VALID_CAMPUS_HUBS.find(h => {
          const regex = new RegExp(`(^|[^A-Z])${h}([^A-Z]|$)`, 'i');
          return regex.test(combinedText);
        });
        if (matched) chosenHub = matched;
      }

      if (!chosenHub && (isExplicitCampusArea || isHubTrx || isHandCashProvider)) {
        chosenHub = 'UIU';
      }

      isCampusHub = Boolean(chosenHub && VALID_CAMPUS_HUBS.includes(chosenHub)) || isExplicitCampusArea || isHubTrx || isHandCashProvider;
      if (isCampusHub && !chosenHub) {
        chosenHub = 'UIU';
      }
    } else {
      // Outside Dhaka: smoothly route through regular courier (৳120 delivery) without throwing error
      chosenHub = '';
      isCampusHub = false;
    }

    const validMethods = ['full_online', 'cod_advance'];
    const pMethod = validMethods.includes(paymentMethod) ? paymentMethod : 'full_online';
    const isFreeCampusCOD = (isCampusHub && (pMethod === 'cod_advance' || paymentProvider === 'hand_cash'));
    const pProvider = isFreeCampusCOD ? 'hand_cash' : ((paymentProvider === 'nagad') ? 'nagad' : (paymentProvider === 'hand_cash' ? 'hand_cash' : 'bkash'));

    let cleanedSender = senderNumber ? senderNumber.replace(/[\s-]/g, '').trim() : '';
    let trxId = transactionId ? transactionId.replace(/[^A-Za-z0-9-]/g, '').toUpperCase() : '';

    // If campus hub + cash on delivery, advance is ৳0 so payment inputs are optional
    if (isFreeCampusCOD) {
      if (!cleanedSender) cleanedSender = cleanedPhone;
      if (!trxId) trxId = `CAMPUS-COD-${Date.now().toString().slice(-6)}`;
    } else {
      // Customer verification via bKash/Nagad Sender Mobile Number
      if (!cleanedSender || !/^01[3-9]\d{8}$/.test(cleanedSender)) {
        return res.status(400).json({
          success: false,
          error: 'Please enter the valid 11-digit bKash or Nagad sender mobile number from which payment was made.'
        });
      }

      // If customer did not enter TrxID (removed from UI), auto-generate internal transaction reference
      if (!trxId) {
        trxId = `TXN-${cleanedSender.slice(-4)}-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;
      }
    }

    // Safety check for duplicate TrxID (only if custom TrxID was provided)
    if (transactionId && isConnected()) {
      try {
        const existingOrder = await Order.findOne({ transactionId: trxId });
        if (existingOrder) {
          // If collision occurs with an explicit custom TrxID, append random salt instead of failing
          trxId = `${trxId}-${Math.floor(1000 + Math.random() * 9000)}`;
        }
      } catch (e) {}
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Your shopping cart is empty.'
      });
    }

    // 3. Authoritative Server-Side Product & Price Calculation
    let productSubtotal = 0;
    let totalCOGS = 0;
    const orderItems = [];

    for (const item of items) {
      const qty = parseInt(item.quantity, 10);
      if (isNaN(qty) || qty <= 0) continue;

      const pId = item.id ? item.id.toLowerCase().trim() : '';
      let prod = null;

      if (isConnected()) {
        try {
          prod = await Product.findOne({ id: pId });
        } catch (e) {}
      }

      let price = 799;
      let origPrice = 850;
      let cogs = 320;
      let name = item.name || (item.id ? item.id.toUpperCase() : 'Fragrance');
      let volume = '30ml';

      if (prod) {
        price = prod.price;
        origPrice = prod.originalPrice;
        cogs = prod.cogs || 320;
        name = prod.name;
        volume = prod.volume || '30ml';

        // Verify stock availability
        if (typeof prod.stock === 'number' && prod.stock <= 0) {
          return res.status(400).json({
            success: false,
            error: `Sorry, "${prod.name}" is currently out of stock.`
          });
        }
        if (typeof prod.stock === 'number' && prod.stock < qty) {
          return res.status(400).json({
            success: false,
            error: `Sorry, only ${prod.stock} bottle(s) of "${prod.name}" available in stock.`
          });
        }
      } else if (CATALOG_PRICES[pId]) {
        price = CATALOG_PRICES[pId].price;
        origPrice = CATALOG_PRICES[pId].originalPrice;
        cogs = CATALOG_PRICES[pId].cogs;
        name = CATALOG_PRICES[pId].name;
        volume = CATALOG_PRICES[pId].volume;
      }

      const itemTotal = price * qty;
      productSubtotal += itemTotal;
      totalCOGS += (cogs * qty);

      orderItems.push({
        productId: pId,
        productName: name,
        volume,
        price,
        originalPrice: origPrice,
        cogs,
        quantity: qty,
        itemTotal
      });
    }

    if (orderItems.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No valid products in cart.'
      });
    }

    // 4. Delivery Calculation (Campus Hub ৳0 FREE vs Inside Dhaka ৳60 vs Outside Dhaka ৳120)
    let deliveryInside = 60;
    let deliveryOutside = 120;

    if (isConnected()) {
      try {
        const insideSet = await Setting.findOne({ key: 'deliveryChargeInsideDhaka' });
        if (insideSet) deliveryInside = Number(insideSet.value);
        const outsideSet = await Setting.findOne({ key: 'deliveryChargeOutsideDhaka' });
        if (outsideSet) deliveryOutside = Number(outsideSet.value);
      } catch (e) {}
    }

    let deliveryCharge = 0;
    let finalDeliveryArea = 'insideDhaka';

    if (isCampusHub) {
      deliveryCharge = 0;
      finalDeliveryArea = 'campusHub';
    } else {
      // District logic: 'Dhaka' defaults to insideDhaka, any other district defaults to outsideDhaka
      const isDhakaDistrict = customer.district.trim().toLowerCase() === 'dhaka';
      const isInsideDhaka = (deliveryArea === 'insideDhaka' || (isDhakaDistrict && deliveryArea !== 'outsideDhaka'));
      deliveryCharge = isInsideDhaka ? deliveryInside : deliveryOutside;
      finalDeliveryArea = isInsideDhaka ? 'insideDhaka' : 'outsideDhaka';
    }

    const totalPayable = productSubtotal + deliveryCharge;

    // 5. Payment Method Specific Figures
    let advancePaid = 0;
    let cashDueOnDelivery = 0;

    if (pMethod === 'full_online') {
      // 100% Advance Payment
      advancePaid = totalPayable;
      cashDueOnDelivery = 0;
    } else if (pMethod === 'cod_advance') {
      // Cash on Delivery with Delivery Charge paid in advance (৳0 if campus hub)
      advancePaid = deliveryCharge;
      cashDueOnDelivery = productSubtotal;
    } else {
      advancePaid = totalPayable;
      cashDueOnDelivery = 0;
    }

    // 6. Atomic Inventory Reservation
    const decrementedItems = [];
    if (isConnected()) {
      for (const item of orderItems) {
        const pId = item.productId;
        const qty = Number(item.quantity) || 1;
        if (!pId) continue;

        const updatedProd = await Product.findOneAndUpdate(
          { id: pId, stock: { $gte: qty } },
          { $inc: { stock: -qty } },
          { new: true }
        );

        if (!updatedProd) {
          // Rollback any items decremented so far in this multi-item order
          for (const roll of decrementedItems) {
            try {
              await Product.updateOne({ id: roll.id }, { $inc: { stock: roll.qty } });
            } catch (rErr) {
              console.error(`[Inventory Rollback Error] Failed to revert ${roll.id}:`, rErr.message);
            }
          }
          return res.status(400).json({
            success: false,
            error: `Sorry, "${item.productName || pId}" is out of stock or requested quantity (${qty}) exceeds available inventory.`
          });
        }

        decrementedItems.push({ id: pId, qty });
        console.log(`[Inventory Stock Atomic] Deducted ${qty} bottle(s) from "${pId}". Remaining stock: ${updatedProd.stock}`);
      }
    } else if (memoryStore && memoryStore.products && memoryStore.products.length) {
      for (const item of orderItems) {
        const pId = item.productId;
        const qty = Number(item.quantity) || 1;
        const memProd = memoryStore.products.find(p => p.id === pId);
        if (memProd && typeof memProd.stock === 'number') {
          if (memProd.stock < qty) {
            for (const roll of decrementedItems) {
              const prev = memoryStore.products.find(p => p.id === roll.id);
              if (prev) prev.stock += roll.qty;
            }
            return res.status(400).json({
              success: false,
              error: `Sorry, "${item.productName || pId}" is out of stock in memory store.`
            });
          }
          memProd.stock -= qty;
          decrementedItems.push({ id: pId, qty });
        }
      }
    }

    // 7. Generate Collision-Proof Unique IDs (Safe for high-concurrency bursts of 300-1000+ simultaneous orders)
    const crypto = require('crypto');
    const uniqueSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const orderNumber = `DLC-${Date.now().toString().slice(-6)}-${uniqueSuffix}`;

    const orderData = {
      orderNumber,
      transactionId: trxId,
      customer: {
        fullName: customer.fullName.trim(),
        phone: cleanedPhone,
        email: customer.email ? customer.email.trim() : '',
        district: customer.district.trim(),
        address: customer.address.trim(),
        orderNotes: customer.orderNotes ? customer.orderNotes.trim() : ''
      },
      items: orderItems,
      productSubtotal,
      deliveryArea: finalDeliveryArea,
      deliveryCharge,
      deliveryHub: isCampusHub ? chosenHub : '',
      totalPayable,
      totalPaid: advancePaid,
      paymentMethod: pMethod,
      paymentProvider: pProvider,
      senderNumber: cleanedSender,
      advancePaid,
      cashDueOnDelivery,
      totalProductCost: totalCOGS,
      actualCourierCost: isCampusHub ? 0 : (finalDeliveryArea === 'insideDhaka' ? deliveryInside : deliveryOutside),
      gatewayFee: 0,
      netProfit: pMethod === 'full_online' 
        ? (totalPayable - totalCOGS - deliveryCharge)
        : (advancePaid - deliveryCharge), // For COD, initial profit reflects advance until courier settles product price
      paymentStatus: 'awaiting_verification',
      orderStatus: 'processing',
      paymentDetails: {
        bankTranId: trxId,
        cardType: isFreeCampusCOD ? `Campus Hand-to-Hand (${chosenHub})` : `${pProvider.toUpperCase()} (${pMethod === 'full_online' ? '100% Online' : 'COD Advance Fee'})`,
        cardBrand: isFreeCampusCOD ? 'HAND_CASH' : pProvider.toUpperCase(),
        valId: `TRX-${cleanedSender.slice(-4)}-${trxId.slice(-4)}`,
        validatedAt: new Date()
      },
      createdAt: new Date()
    };

    let order;
    if (isConnected()) {
      try {
        order = await Order.create(orderData);
      } catch (e) {
        if (e.code === 11000) {
          try {
            orderData.orderNumber = `DLC-${Date.now().toString().slice(-6)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            orderData.transactionId = `TXN-${cleanedSender.slice(-4)}-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
            order = await Order.create(orderData);
          } catch (retryErr) {
            e = retryErr;
          }
        }

        if (!order) {
          if (process.env.NODE_ENV === 'production') {
            for (const roll of decrementedItems) {
              try { await Product.updateOne({ id: roll.id }, { $inc: { stock: roll.qty } }); } catch (_) {}
            }
            return res.status(503).json({
              success: false,
              error: 'Service temporarily unavailable. Please try again in a moment.'
            });
          }
          order = {
            _id: 'MEM_' + Date.now(),
            ...orderData,
            save: async function() {
              const idx = memoryStore.orders.findIndex(o => o.transactionId === this.transactionId);
              if (idx > -1) memoryStore.orders[idx] = this;
              return this;
            }
          };
          memoryStore.orders.push(order);
        }
      }
    } else {
      if (process.env.NODE_ENV === 'production') {
        for (const roll of decrementedItems) {
          try { await Product.updateOne({ id: roll.id }, { $inc: { stock: roll.qty } }); } catch (_) {}
        }
        return res.status(503).json({
          success: false,
          error: 'Service temporarily unavailable. Please try again in a moment.'
        });
      }
      order = {
        _id: 'MEM_' + Date.now(),
        ...orderData,
        save: async function() {
          const idx = memoryStore.orders.findIndex(o => o.transactionId === this.transactionId);
          if (idx > -1) memoryStore.orders[idx] = this;
          return this;
        }
      };
      memoryStore.orders.push(order);
    }

    // Sync memoryStore product stock if running in hybrid mode
    if (memoryStore.products && memoryStore.products.length) {
      for (const roll of decrementedItems) {
        const memProd = memoryStore.products.find(p => p.id === roll.id);
        if (memProd && typeof memProd.stock === 'number') {
          memProd.stock = Math.max(0, memProd.stock - roll.qty);
        }
      }
    }

    // Trigger DÉLICE Profit Calculation if order is already paid or delivered
    try {
      if (order.paymentStatus === 'paid' || order.orderStatus === 'delivered') {
        await deliceProfitService.allocateOrderSale(order);
      }
    } catch (_) {}

    res.status(201).json({
      success: true,
      order: {
        orderNumber: order.orderNumber,
        transactionId: order.transactionId,
        totalPayable: order.totalPayable,
        deliveryCharge: order.deliveryCharge,
        deliveryHub: order.deliveryHub || '',
        advancePaid: order.advancePaid,
        cashDueOnDelivery: order.cashDueOnDelivery,
        paymentMethod: order.paymentMethod,
        paymentProvider: order.paymentProvider
      },
      redirectUrl: `/payment-success.html?orderId=${order.orderNumber}&tranId=${order.transactionId}`
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get all orders (Admin)
 */
exports.getAllOrders = async (req, res, next) => {
  try {
    const { status, paymentStatus, paymentMethod, search } = req.query;

    if (isConnected()) {
      let query = {};
      if (status && status !== 'all') query.orderStatus = status;
      if (paymentStatus && paymentStatus !== 'all') query.paymentStatus = paymentStatus;
      if (paymentMethod && paymentMethod !== 'all') {
        if (paymentMethod === 'bkash') {
          query.$or = [{ paymentProvider: 'bkash' }, { paymentProvider: { $exists: false } }];
        } else if (paymentMethod === 'nagad') {
          query.paymentProvider = 'nagad';
        } else if (paymentMethod === 'cod_advance' || paymentMethod === 'cash_on_delivery') {
          query.$or = [{ paymentMethod: 'cod_advance' }, { paymentProvider: 'hand_cash' }];
        } else {
          query.paymentMethod = paymentMethod;
        }
      }
      if (search) {
        query.$or = [
          { orderNumber: new RegExp(search, 'i') },
          { transactionId: new RegExp(search, 'i') },
          { senderNumber: new RegExp(search, 'i') },
          { 'customer.phone': new RegExp(search, 'i') },
          { 'customer.fullName': new RegExp(search, 'i') },
          { 'customer.district': new RegExp(search, 'i') }
        ];
      }
      const [orders, allocations] = await Promise.all([
        Order.find(query).sort({ createdAt: -1 }).lean(),
        DeliceProfitAllocation.find({ isReversal: false })
          .select('orderNumber orderId bottlesSold totalRevenue totalPrincipalRepaid totalDistributableProfit fundAllocations')
          .lean()
          .catch(() => [])
      ]);

      const allocMap = {};
      allocations.forEach(a => {
        const key = a.orderNumber || a.orderId;
        if (!allocMap[key]) {
          allocMap[key] = {
            bottlesSold: 0,
            totalRevenue: 0,
            totalPrincipalRepaid: 0,
            totalDistributableProfit: 0,
            fundAllocations: a.fundAllocations
          };
        }
        allocMap[key].bottlesSold += a.bottlesSold;
        allocMap[key].totalRevenue += a.totalRevenue;
        allocMap[key].totalPrincipalRepaid += a.totalPrincipalRepaid;
        allocMap[key].totalDistributableProfit += a.totalDistributableProfit;
      });

      const enrichedOrders = orders.map(o => {
        const obj = o.toObject ? o.toObject() : { ...o };
        obj.deliceProfit = allocMap[o.orderNumber] || allocMap[String(o._id)] || null;
        return obj;
      });

      return res.json({ success: true, count: enrichedOrders.length, orders: enrichedOrders });
    }

    // In-Memory store filtering
    let orders = [...memoryStore.orders];
    if (status && status !== 'all') {
      orders = orders.filter(o => o.orderStatus === status);
    }
    if (paymentStatus && paymentStatus !== 'all') {
      orders = orders.filter(o => o.paymentStatus === paymentStatus);
    }
    if (paymentMethod && paymentMethod !== 'all') {
      if (paymentMethod === 'bkash') {
        orders = orders.filter(o => o.paymentProvider === 'bkash' || !o.paymentProvider);
      } else if (paymentMethod === 'nagad') {
        orders = orders.filter(o => o.paymentProvider === 'nagad');
      } else if (paymentMethod === 'cod_advance' || paymentMethod === 'cash_on_delivery') {
        orders = orders.filter(o => o.paymentMethod === 'cod_advance' || o.paymentProvider === 'hand_cash');
      } else {
        orders = orders.filter(o => o.paymentMethod === paymentMethod);
      }
    }
    if (search) {
      const s = search.toLowerCase();
      orders = orders.filter(o => 
        (o.orderNumber && o.orderNumber.toLowerCase().includes(s)) ||
        (o.transactionId && o.transactionId.toLowerCase().includes(s)) ||
        (o.senderNumber && o.senderNumber.toLowerCase().includes(s)) ||
        (o.customer?.phone && o.customer.phone.includes(s)) ||
        (o.customer?.fullName && o.customer.fullName.toLowerCase().includes(s)) ||
        (o.customer?.district && o.customer.district.toLowerCase().includes(s))
      );
    }

    const memAllocations = (memoryStore.deliceProfitAllocations || []).filter(a => !a.isReversal);
    const allocMap = {};
    memAllocations.forEach(a => {
      const key = a.orderNumber || a.orderId;
      if (!allocMap[key]) {
        allocMap[key] = {
          bottlesSold: 0,
          totalRevenue: 0,
          totalPrincipalRepaid: 0,
          totalDistributableProfit: 0,
          fundAllocations: a.fundAllocations
        };
      }
      allocMap[key].bottlesSold += a.bottlesSold;
      allocMap[key].totalRevenue += a.totalRevenue;
      allocMap[key].totalPrincipalRepaid += a.totalPrincipalRepaid;
      allocMap[key].totalDistributableProfit += a.totalDistributableProfit;
    });

    const enrichedOrders = orders.map(o => {
      const obj = { ...o };
      obj.deliceProfit = allocMap[o.orderNumber] || allocMap[String(o._id)] || null;
      return obj;
    });

    res.json({ success: true, count: enrichedOrders.length, orders: enrichedOrders });
  } catch (err) {
    next(err);
  }
};

/**
 * Get order by ID
 */
exports.getOrderById = async (req, res, next) => {
  try {
    let order = null;
    if (isConnected()) {
      try {
        order = await Order.findById(req.params.id);
      } catch (e) {}
    }
    if (!order) {
      order = memoryStore.orders.find(o => String(o._id) === req.params.id || o.orderNumber === req.params.id);
    }
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }
    res.json(order);
  } catch (err) {
    next(err);
  }
};

/**
 * Get sanitized order receipt by Transaction ID strictly (Publicly accessible for receipt)
 * Protects customer PII and prevents sequential enumeration of Order IDs or ObjectIds.
 */
exports.getOrderByTransactionId = async (req, res, next) => {
  try {
    const { tranId } = req.params;
    if (!tranId || typeof tranId !== 'string') {
      return res.status(400).json({ success: false, error: 'Valid Order ID or Transaction Reference is required.' });
    }

    const cleanTranId = tranId.replace(/[^A-Za-z0-9-]/g, '').trim().toUpperCase();
    let order = null;

    if (isConnected()) {
      try {
        order = await Order.findOne({
          $or: [
            { transactionId: cleanTranId },
            { orderNumber: cleanTranId }
          ]
        }).lean();
      } catch (e) {}
    }
    if (!order) {
      order = memoryStore.orders.find(o => 
        (o.transactionId && o.transactionId.toUpperCase() === cleanTranId) ||
        (o.orderNumber && o.orderNumber.toUpperCase() === cleanTranId)
      );
    }
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found for this Reference or Order ID.' });
    }

    const maskedPhone = maskPhoneNumber(order.customer?.phone);
    const maskedSender = maskPhoneNumber(order.senderNumber);
    const district = order.customer?.district || 'Dhaka';
    const hub = order.deliveryHub || '';

    const sanitizedReceipt = {
      orderNumber: order.orderNumber,
      transactionId: order.transactionId,
      createdAt: order.createdAt,
      deliveryArea: order.deliveryArea,
      deliveryCharge: order.deliveryCharge,
      deliveryHub: hub,
      paymentMethod: order.paymentMethod,
      paymentProvider: order.paymentProvider,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      productSubtotal: order.productSubtotal,
      totalPayable: order.totalPayable,
      advancePaid: order.advancePaid,
      cashDueOnDelivery: order.cashDueOnDelivery,
      senderNumber: maskedSender,
      items: (order.items || []).map(i => ({
        productId: i.productId,
        productName: i.productName,
        price: i.price,
        originalPrice: i.originalPrice,
        quantity: i.quantity,
        volume: i.volume || '30ml'
      })),
      customer: {
        fullName: order.customer?.fullName || 'Valued Customer',
        phone: maskedPhone,
        district: district,
        address: hub ? `${hub} Campus Hub, Dhaka` : `${district} (Detailed street address protected)`
      }
    };

    res.json(sanitizedReceipt);
  } catch (err) {
    next(err);
  }
};

/**
 * Update order status & payment verification (Admin)
 */
exports.updateOrderStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { orderStatus, paymentStatus, actualCourierCost, gatewayFee } = req.body;

    let order = null;
    if (isConnected()) {
      try {
        order = await Order.findById(id);
      } catch (e) {}
    }
    if (!order) {
      order = memoryStore.orders.find(o => String(o._id) === id);
    }

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const previousOrderStatus = order.orderStatus;
    const isNowCancelled = (orderStatus === 'cancelled');
    const wasCancelled = (previousOrderStatus === 'cancelled');

    // Handle stock restoration on cancellation
    if (isNowCancelled && !wasCancelled) {
      for (const item of (order.items || [])) {
        const pId = item.productId || item.id;
        const qty = Number(item.quantity) || 1;
        if (!pId) continue;

        if (isConnected()) {
          try {
            await Product.updateOne({ id: pId }, { $inc: { stock: qty } });
            console.log(`[Inventory Stock] Restored ${qty} bottle(s) to "${pId}" (Order cancelled).`);
          } catch (e) {
            console.error(`[Stock Restore Error] Failed for ${pId}:`, e.message);
          }
        }

        if (memoryStore.products && memoryStore.products.length) {
          const memProd = memoryStore.products.find(p => p.id === pId);
          if (memProd) {
            memProd.stock = (Number(memProd.stock) || 0) + qty;
          }
        }
      }
    } else if (!isNowCancelled && wasCancelled && orderStatus) {
      // Re-deduct stock if un-cancelling / reopening an order
      for (const item of (order.items || [])) {
        const pId = item.productId || item.id;
        const qty = Number(item.quantity) || 1;
        if (!pId) continue;

        if (isConnected()) {
          try {
            const currentProd = await Product.findOne({ id: pId });
            if (currentProd) {
              const updatedStock = Math.max(0, (Number(currentProd.stock) || 0) - qty);
              await Product.updateOne({ _id: currentProd._id }, { $set: { stock: updatedStock } });
              console.log(`[Inventory Stock] Re-deducted ${qty} bottle(s) from "${pId}" (Order reopened).`);
            }
          } catch (e) {
            console.error(`[Stock Re-deduct Error] Failed for ${pId}:`, e.message);
          }
        }

        if (memoryStore.products && memoryStore.products.length) {
          const memProd = memoryStore.products.find(p => p.id === pId);
          if (memProd) {
            memProd.stock = Math.max(0, (Number(memProd.stock) || 0) - qty);
          }
        }
      }
    }

    if (orderStatus) {
      order.orderStatus = orderStatus;
      // If delivered, cash due from rider is collected
      if (orderStatus === 'delivered') {
        order.paymentStatus = 'paid';
        order.totalPaid = order.totalPayable;
      }
    }

    if (paymentStatus) {
      order.paymentStatus = paymentStatus;
      if (paymentStatus === 'paid') {
        order.totalPaid = order.totalPayable;
      }
    }

    if (actualCourierCost !== undefined) {
      order.actualCourierCost = Number(actualCourierCost);
    }
    if (gatewayFee !== undefined) {
      order.gatewayFee = Number(gatewayFee);
    }

    // Profit calculation:
    // If fully paid or delivered, full net profit is realized
    const revenue = (order.paymentStatus === 'paid' || order.orderStatus === 'delivered')
      ? order.totalPayable
      : (order.advancePaid || 0);

    order.netProfit = Math.round((revenue
      - (order.totalProductCost || 0)
      - (order.actualCourierCost || 0)
      - (order.gatewayFee || 0)) * 100) / 100;

    await order.save();

    // Trigger DÉLICE Profit Calculation & Capital Recovery Engine
    try {
      if (order.paymentStatus === 'paid' || order.orderStatus === 'delivered') {
        await deliceProfitService.allocateOrderSale(order);
      } else {
        await deliceProfitService.reverseOrderSale(order, `Order status: ${order.orderStatus} / ${order.paymentStatus}`);
      }
      await deliceProfitService.reconcileWithOrders();
    } catch (allocErr) {
      console.error('[DÉLICE Profit Hook Error]', allocErr.message);
    }

    res.json({ success: true, order });
  } catch (err) {
    next(err);
  }
};

/**
 * Permanently Delete Order (Admin Only)
 * Restores product inventory stock if order was holding stock.
 * Completely deletes the order document from MongoDB Atlas forever.
 * DELETE /api/orders/:id
 */
exports.deleteOrder = async (req, res, next) => {
  try {
    const orderId = req.params.id;
    let order = null;

    if (isConnected()) {
      try {
        order = await Order.findById(orderId);
      } catch (e) {}
    }
    if (!order && memoryStore.orders) {
      order = memoryStore.orders.find(o => String(o._id) === String(orderId));
    }

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    // 1. Critical Inventory Protection: Restore stock if the order was holding stock
    const wasCancelled = order.orderStatus === 'cancelled';
    if (!wasCancelled) {
      for (const item of (order.items || [])) {
        const pId = item.productId || item.id;
        const qty = Number(item.quantity) || 1;
        if (isConnected()) {
          try {
            await Product.updateOne({ id: pId }, { $inc: { stock: qty } });
            console.log(`[Inventory Stock] Restored ${qty} bottle(s) to "${pId}" on order permanent deletion.`);
          } catch (e) {
            console.error(`[Stock Restore Error on Delete] Failed for ${pId}:`, e.message);
          }
        }
        if (memoryStore.products) {
          const memProd = memoryStore.products.find(p => p.id === pId);
          if (memProd) {
            memProd.stock = (Number(memProd.stock) || 0) + qty;
          }
        }
      }
    }

    // 2. If order had allocated profit, reverse it cleanly
    try {
      if (order.paymentStatus === 'paid' || order.orderStatus === 'delivered') {
        await deliceProfitService.reverseOrderSale(order, `Order #${order.orderNumber} permanently deleted by admin.`);
        await deliceProfitService.reconcileWithOrders();
      }
    } catch (_) {}

    // 3. Permanently Delete from MongoDB Atlas Database
    if (isConnected()) {
      await Order.findByIdAndDelete(order._id);
    }

    // 4. Permanently Delete from in-memory fallback
    if (memoryStore.orders) {
      memoryStore.orders = memoryStore.orders.filter(o => String(o._id) !== String(order._id));
    }

    console.log(`[Order Permanent Delete] Order #${order.orderNumber} (${order._id}) permanently purged from MongoDB.`);

    res.json({
      success: true,
      message: `Order #${order.orderNumber} has been permanently deleted from database and stock restored.`
    });
  } catch (err) {
    console.error('[Delete Order Error]', err.message);
    next(err);
  }
};
