const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require('node:crypto');

const encryptionKey = () => createHmac('sha256', process.env.JWT_SECRET)
  .update('sales-delivery-otp:v1')
  .digest();

const orderContext = (order) => Buffer.from(`${order._id}:${order.salesAssociateId}`);

function encryptSalesDeliveryOtp(order, otp) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(orderContext(order));
  const ciphertext = Buffer.concat([cipher.update(otp, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(value => value.toString('base64')).join(':');
}

function getSalesHistoryDeliveryOtp(order, user) {
  if (user?.role !== 'sales' || !order.salesAssociateId ||
      String(order.salesAssociateId) !== String(user._id) ||
      !order.placedBySalesAssociate || !order.salesDeliveryOtpIssued ||
      !order.salesDeliveryOtpEncrypted || order.deliveryOtpVerifiedAt ||
      ['Delivered', 'Cancelled'].includes(order.orderStatus)) {
    return null;
  }

  try {
    const [iv, tag, ciphertext] = order.salesDeliveryOtpEncrypted.split(':')
      .map(value => Buffer.from(value, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAAD(orderContext(order));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // An unavailable code must not prevent the salesperson from viewing order history.
    return null;
  }
}

module.exports = { encryptSalesDeliveryOtp, getSalesHistoryDeliveryOtp };
