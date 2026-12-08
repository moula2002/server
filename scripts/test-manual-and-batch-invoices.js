const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

function extractPdfText(buf) {
  const raw = buf.toString('latin1');
  const parts = [raw];
  const regex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = regex.exec(raw)) !== null) {
    try {
      const inflated = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
      const decodedHex = inflated.replace(/<([0-9a-fA-F]+)>/g, (_, hex) => Buffer.from(hex, 'hex').toString('utf8'));
      parts.push(decodedHex.replace(/\]\s*TJ|\)\s*Tj/g, '').replace(/\[|<|>|\s+-?\d+\s+/g, ''));
    } catch {}
  }
  return parts.join('\n');
}
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');
const SellerInvoice = require('../models/SellerInvoice');
const Admin = require('../models/Admin');
const sellerInvoicesRouter = require('../routes/sellerInvoices');
const { generateSellerInvoicePDF } = require('../utils/pdfInvoice');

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
  console.log('   END-TO-END MANUAL & BATCH INVOICE VERIFICATION SUITE         ');
  console.log('================================================================\n');

  await mongoose.connect(process.env.MONGODB_URI);

  // 1. Schema & UI checks
  console.log('--- 1. SCHEMA & FRONTEND CHECKS ---');
  const manualInvDoc = new SellerInvoice({
    sellerId: new mongoose.Types.ObjectId(),
    invoiceNumber: 'TEST-MANUAL-001',
    serialNumber: '1',
    startDate: null,
    endDate: null
  });
  assert(!manualInvDoc.validateSync(), 'SellerInvoice schema allows startDate=null and endDate=null');

  const sellerInvoicesJsx = fs.readFileSync(path.resolve(__dirname, '../../../Zudo-sellerpanel/src/pages/Invoices.jsx'), 'utf8');
  const adminInvoicesJsx = fs.readFileSync(path.resolve(__dirname, '../../../Zudo-Adminpanel/src/pages/Invoices.jsx'), 'utf8');
  assert(sellerInvoicesJsx.includes('START DATE (OPTIONAL)') && sellerInvoicesJsx.includes('Upload Invoice Files *'), 'Seller Panel Invoices.jsx enforces mandatory files and optional dates');
  assert(adminInvoicesJsx.includes('PDF DOCUMENT') && adminInvoicesJsx.includes('handleTriggerFileDownload') && adminInvoicesJsx.includes('S.No:'), 'Admin Panel Invoices.jsx supports S.No, PDF preview, image preview, and file download');

  // 2. Live API Integration Tests (Seller + Admin)
  console.log('\n--- 2. LIVE API & MONGODB INTEGRATION TESTS ---');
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
  const admin = await Admin.findOne({});
  if (!seller || !admin) {
    throw new Error('Missing seller or admin in database for integration tests');
  }

  const sellerToken = jwt.sign({ id: seller._id.toString(), role: 'seller', tokenVersion: seller.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const adminToken = jwt.sign({ id: admin._id.toString(), role: admin.role || 'super_admin', tokenVersion: admin.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const app = express();
  app.use(express.json());
  app.use('/api/seller-invoices', sellerInvoicesRouter);

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const createdIds = [];
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

  try {
    // T1: Seller manually uploads an invoice as an image
    const imgInvNum = `IMG-${Date.now()}`;
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '101', invoiceNumber: imgInvNum, startDate: null, endDate: null }]));
      form.append('invoice_0_image_0', new Blob([pngBytes], { type: 'image/png' }), 'receipt.png');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      const inv = body.invoices?.[0];
      if (inv?._id) createdIds.push(inv._id);
      assert(
        res.status === 201 && inv?.images?.length === 1 && inv.images[0].fileUrl && inv.images[0].mimeType === 'image/png',
        `T1: Seller manually uploaded image invoice (${imgInvNum}) with fileUrl`
      );
    }

    // T2: Seller manually uploads an invoice as a PDF
    const pdfInvNum = `PDF-${Date.now()}`;
    let pdfInvId = null;
    let pdfImageId = null;
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '102', invoiceNumber: pdfInvNum, startDate: null, endDate: null }]));
      form.append('invoice_0_image_0', new Blob([pdfBytes], { type: 'application/pdf' }), 'tax-invoice.pdf');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      const inv = body.invoices?.[0];
      if (inv?._id) {
        createdIds.push(inv._id);
        pdfInvId = inv._id;
        pdfImageId = inv.images?.[0]?._id;
      }
      assert(
        res.status === 201 && inv?.images?.length === 1 && inv.images[0].mimeType === 'application/pdf',
        `T2: Seller manually uploaded PDF invoice (${pdfInvNum})`
      );
    }

    // T3 & T4: Multiple files (2 images + 1 PDF) saved in DB for one invoice
    const multiInvNum = `MULTI-${Date.now()}`;
    let multiInvId = null;
    {
      const form = new FormData();
      form.append('invoices', JSON.stringify([{ isManual: true, serialNumber: '103', invoiceNumber: multiInvNum, startDate: '2026-12-01', endDate: null }]));
      form.append('invoice_0_image_0', new Blob([pngBytes], { type: 'image/png' }), 'page1.png');
      form.append('invoice_0_image_1', new Blob([pngBytes], { type: 'image/png' }), 'page2.png');
      form.append('invoice_0_image_2', new Blob([pdfBytes], { type: 'application/pdf' }), 'summary.pdf');
      const res = await fetch(`${baseUrl}/api/seller-invoices/generate-batch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerToken}` },
        body: form
      });
      const body = await res.json();
      const inv = body.invoices?.[0];
      if (inv?._id) {
        createdIds.push(inv._id);
        multiInvId = inv._id;
      }
      assert(
        res.status === 201 && inv?.images?.length === 3 && inv.startDate !== null && inv.endDate === null,
        `T3/T4: Multi-file invoice (${multiInvNum}) saved 3 files (2 PNG + 1 PDF) with optional endDate=null`
      );
    }

    // T5: Admin Panel API /admin/all returns correct seller, S.No, invoiceNumber, dates, and all file URLs without duplication
    {
      const res = await fetch(`${baseUrl}/api/seller-invoices/admin/all`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const allInvoices = await res.json();
      const foundMulti = Array.isArray(allInvoices) ? allInvoices.filter(i => String(i._id) === String(multiInvId)) : [];
      assert(
        res.status === 200 && foundMulti.length === 1 && foundMulti[0].images?.length === 3 && foundMulti[0].serialNumber === '103' && foundMulti[0].images[2].fileUrl,
        `T5: Admin /admin/all returned multi-file invoice once with 3 fileUrls and S.No=103`,
        { status: res.status, totalReturned: Array.isArray(allInvoices) ? allInvoices.length : allInvoices, foundCount: foundMulti.length, firstMatch: foundMulti[0] }
      );
    }

    // T6: Verify inline viewing & ?download=1 attachment header for PDF
    if (pdfInvId && pdfImageId) {
      const viewRes = await fetch(`${baseUrl}/api/seller-invoices/${pdfInvId}/images/${pdfImageId}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const dlRes = await fetch(`${baseUrl}/api/seller-invoices/${pdfInvId}/images/${pdfImageId}?download=1`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert(
        viewRes.status === 200 && viewRes.headers.get('content-type')?.includes('application/pdf') && viewRes.headers.get('content-disposition')?.includes('inline'),
        'T6a: Admin inline PDF view returns application/pdf with inline disposition'
      );
      assert(
        dlRes.status === 200 && dlRes.headers.get('content-disposition')?.includes('attachment'),
        'T6b: Admin file download (?download=1) returns attachment disposition'
      );
    }

    // T7: Existing Batch Generation with dates & orderId
    if (order) {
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
        'T7: Existing batch-generated invoice with orderId & dates continues to succeed (201)'
      );
    }

    // T8: PDF generation for Manual/Bulk invoice omits Order Breakdown & Commission Details
    {
      const manualPdfBuf = await generateSellerInvoicePDF({
        invoice: { invoiceNumber: '2', serialNumber: '2', isManual: true, status: 'Pending', startDate: null, endDate: null },
        seller,
        orders: [],
        images: [
          { data: pngBytes, mimeType: 'image/png', filename: 'bulk1.png' },
          { data: pngBytes, mimeType: 'image/png', filename: 'bulk2.png' }
        ]
      });
      const pdfStr = extractPdfText(manualPdfBuf);
      assert(
        manualPdfBuf.length > 500 &&
        !pdfStr.includes('Order Breakdown') &&
        !pdfStr.includes('Commission Details') &&
        !pdfStr.includes('Net Payout to Seller') &&
        !pdfStr.includes('Bulk Delivery'),
        'T8: Manual/Bulk Invoice PDF hides Order Breakdown, Commission Details, and Net Payout'
      );
    }

    // T9: PDF generation for Normal invoice preserves Order Breakdown & Commission Details
    if (order) {
      const normalPdfBuf = await generateSellerInvoicePDF({
        invoice: { invoiceNumber: 'INV-00099', orderNumber: order.orderNumber, isManual: false, totalAmount: 1000, netAmount: 1000, status: 'Pending', startDate: new Date('2026-11-01'), endDate: new Date('2026-12-08') },
        seller,
        orders: [order],
        images: [{ data: pngBytes, mimeType: 'image/png', filename: 'inv.png' }]
      });
      const pdfStr = extractPdfText(normalPdfBuf);
      assert(
        normalPdfBuf.length > 500 &&
        pdfStr.includes('Order Breakdown & Commission Details') &&
        pdfStr.includes('Net Payout to Seller'),
        'T9: Normal generated invoice PDF retains Order Breakdown & Commission Details'
      );
    }
  } finally {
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
