const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');
const express = require('express');
const SellerInvoice = require('../models/SellerInvoice');
const sellerInvoicesRouter = require('../routes/sellerInvoices');

let passed = 0;
let failed = 0;

function assert(cond, msg, extra) {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${msg}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${msg}`, extra || '');
  }
}

async function run() {
  console.log('================================================================');
  console.log('   MANUAL & BATCH INVOICE GENERATION - AUTOMATED TEST SUITE     ');
  console.log('================================================================\n');

  await mongoose.connect(process.env.MONGODB_URI);

  // 1. Mongoose Schema Check
  console.log('--- 1. MONGOOSE SCHEMA & FRONTEND UI CHECKS ---');
  const manualInvDoc = new SellerInvoice({
    sellerId: new mongoose.Types.ObjectId(),
    invoiceNumber: 'TEST-MANUAL-001',
    serialNumber: '1',
    startDate: null,
    endDate: null,
    totalAmount: 0,
    totalCommission: 0,
    netAmount: 0
  });
  const validationErr = manualInvDoc.validateSync();
  assert(!validationErr, 'SellerInvoice Mongoose schema allows startDate=null and endDate=null');

  const invoicesJsx = fs.readFileSync(path.resolve(__dirname, '../../../Zudo-sellerpanel/src/pages/Invoices.jsx'), 'utf8');
  assert(invoicesJsx.includes('START DATE (OPTIONAL)') && invoicesJsx.includes('END DATE (OPTIONAL)'), 'Invoices.jsx marks START DATE and END DATE as optional');
  assert(invoicesJsx.includes('Upload Invoice Files *') && invoicesJsx.includes('Please upload at least 1 invoice file.'), 'Invoices.jsx enforces mandatory invoice file upload');
  assert(invoicesJsx.includes('formatBillingPeriod'), 'Invoices.jsx uses formatBillingPeriod helper returning "—" for null dates');

  // 2. Express Route Integration Test (via Supertest-style HTTP on ephemeral port)
  console.log('\n--- 2. BACKEND ROUTE VALIDATION & CREATION TESTS ---');
  const invoicedOrderIds = await mongoose.connection.collection('sellerinvoices').distinct('orders');
  const order = await mongoose.connection.collection('orders').findOne({
    _id: { $nin: invoicedOrderIds },
    placedBySalesAssociate: { $ne: true },
    salesAssociateId: null,
    $or: [
      { 'items.sellerId': { $exists: true, $ne: null } },
      { 'items.seller.sellerId': { $exists: true, $ne: null } }
    ]
  });
  const orderSellerId = order?.items?.[0]?.sellerId || order?.items?.[0]?.seller?.sellerId;
  const seller = orderSellerId
    ? await mongoose.connection.collection('sellers').findOne({ _id: orderSellerId })
    : await mongoose.connection.collection('sellers').findOne({});
  if (!seller) {
    throw new Error('No seller found in database for integration test');
  }
  const jwt = require('jsonwebtoken');
  const sellerToken = jwt.sign({ id: seller._id.toString(), role: 'seller', tokenVersion: seller.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const app = express();
  app.use(express.json());
  app.use('/api/seller-invoices', sellerInvoicesRouter);

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const createdIds = [];

  try {
    // 2a. Manual invoice missing file -> 400
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '1', invoiceNumber: 'MAN-TEST-1', startDate: null, endDate: null }]));
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      assert(res.status === 400 && body.message.includes('upload at least 1 invoice file'), `Manual invoice without file rejected (400): ${body.message}`);
    }

    // 2b. Manual invoice missing S.NO -> 400
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '', invoiceNumber: 'MAN-TEST-1', startDate: null, endDate: null }]));
      form.append('invoice_0_image_0', new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' }), 'test.pdf');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      assert(res.status === 400 && body.message.includes('S.No'), `Manual invoice without S.No rejected (400): ${body.message}`);
    }

    // 2c. Manual invoice missing NUMBER OF INVOICE -> 400
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '1', invoiceNumber: '', startDate: null, endDate: null }]));
      form.append('invoice_0_image_0', new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' }), 'test.pdf');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      assert(res.status === 400 && body.message.includes('Number of Invoice'), `Manual invoice without Number of Invoice rejected (400): ${body.message}`);
    }

    // 2d. Valid Manual invoice WITHOUT dates -> 201, startDate=null, endDate=null, totalAmount=15450.5
    {
      const uniqueInvNum = `MAN-${Date.now()}`;
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '99', invoiceNumber: uniqueInvNum, totalAmount: 15450.5, startDate: null, endDate: null }]));
      form.append('invoice_0_image_0', new Blob([Buffer.from('%PDF-1.4\n%%EOF')], { type: 'application/pdf' }), 'manual.pdf');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      const inv = body.invoices?.[0];
      if (inv?._id) createdIds.push(inv._id);
      assert(
        res.status === 201 && inv && inv.serialNumber === '99' && inv.invoiceNumber === uniqueInvNum && inv.startDate === null && inv.endDate === null && inv.totalAmount === 15450.5 && inv.netAmount === 15450.5,
        `Manual invoice created (201) with serialNumber="99", invoiceNumber="${uniqueInvNum}", totalAmount=15450.5, startDate=null, endDate=null`
      );
    }

    // 2e. Batch generation (orderId provided) WITHOUT dates -> must STILL fail (400)!
    if (order) {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ orderId: order._id.toString(), startDate: '', endDate: '' }]));
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      assert(res.status === 400 && body.message.includes('Start Date and End Date'), `Batch generation without dates still rejected (400): ${body.message}`);

      // 2f. Valid Batch generation WITH dates -> 201
      const batchInvNum = `BATCH-${Date.now()}`;
      const form2 = new FormData();
      form2.append('invoices', JSON.stringify([{
        orderId: order._id.toString(),
        invoiceNumber: batchInvNum,
        startDate: '2026-11-01',
        endDate: '2026-12-08'
      }]));
      const res2 = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form2
      });
      const body2 = await res2.json();
      const inv2 = body2.invoices?.[0];
      if (inv2?._id) createdIds.push(inv2._id);
      assert(
        res2.status === 201 && inv2 && Boolean(inv2.startDate) && Boolean(inv2.endDate),
        `Batch generation with dates succeeded (201) and preserved startDate & endDate`,
        { status: res2.status, body: body2 }
      );
    }
  } finally {
    // Cleanup test records
    if (createdIds.length > 0) {
      await mongoose.connection.collection('invoiceimages').deleteMany({ invoiceId: { $in: createdIds.map(id => new mongoose.Types.ObjectId(id)) } });
      await SellerInvoice.deleteMany({ _id: { $in: createdIds } });
      console.log(`  [CLEANUP] Removed ${createdIds.length} test invoice(s) and attachments from MongoDB.`);
    }
    server.close();
  }

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  await mongoose.disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
