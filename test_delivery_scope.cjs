// Offline regression suite. No external database, credentials or payment service.
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { findCategoryCommission, applyCommission } = require('./utils/pricing');
const { getActivePincodesForLocation } = require('./utils/aggregator');
const id = () => String(new mongoose.Types.ObjectId());
const city = id(), other = id(), category = id(), seller = id(), foreign = id();
const pin = '560001';
const rule = { locationId: city, pincode: pin, unit: 'KG', categoryId: category, commissionType: 'flat', commissionValue: 2 };
const variant = { packetSize: '10 KG', sellerPrice: 100, price: 100, unitSize: 10, priceBasis: 'per_package', measurementBasis: 'KG', gstPercent: 5, stock: 50 };
const product = { ...variant, name: 'Rice', _id: id(), sellerId: seller, categoryId: category, locationId: city,
  b2b: [{ ...variant, priceTiers: [{ minQty: 5, sellerPrice: 90 }] }] };
const invalid = { ...product, _id: id(), sellerId: foreign };
const sellers = [{ _id: seller, locationId: city }, { _id: foreign, locationId: other, dbName: 'zudo-bengaluru', assignedLocations: [{locationId:city}] }];
const user = { _id: id(), name:'customer', role: 'b2b', phone:'9999999999', isVerified:true,
  b2bDeliveryAddress: { address:'Market', city:'Bengaluru', state:'Karnataka', pincode:pin } };
const docs = [product, invalid];
function query(value) {
  return { select(){return this}, populate(){return this}, lean:async()=>structuredClone(value),
    then(resolve){ resolve(value && { ...value, toObject:()=>value }); } };
}
const collection = name => ({
  find:()=>({toArray:async()=>({ sellers, categories:[{_id:category}], commissions:[rule] }[name] || [])}),
  findOne:async()=>name === 'settings' ? {value:0} : null
});
const conn = { name:'zudo-bengaluru', db:{collection}, collection, models:{
  Product: { find:()=>query(docs), findById:k=>query(docs.find(d=>d._id===String(k))) },
  Seller: { find:()=>query(sellers), findById:k=>query(sellers.find(d=>d._id===String(k))) },
  User: { find:()=>query([]), findById:()=>query(user) },
  Pincode: { find: q=>{assert.deepEqual(q,{locationId:city,isActive:true});return query([{code:pin},{code:'560002'}])} },
  Order: {findOne:()=>({sort:async()=>null}),findById:()=>query({_id:id(),userId:user._id,shippingAddress:user.b2bDeliveryAddress,deliveryCharge:0})}
}};
conn.models.Product.db = conn;
const ctx = { conn, locationId:city, dbName:conn.name, location:{_id:city,city:'Bengaluru'} };
require('./utils/aggregator').resolveLocationContext = async key => [city,conn.name,'Bengaluru'].includes(key) ? ctx : null;
require('./utils/deliveryPricing').priceOrder = async (role, address, total)=>({ subtotal:total,deliveryCharge:0,totalAmount:total });
process.env.JWT_SECRET = 'offline-fixture';
const jwt = require('jsonwebtoken');
const adminId=id(), superId=id();
const manager={role:'manager', _id:adminId,locationId:city};
const globalAdmin={role:'super_admin', _id:superId};
require('./models/Admin').findById = key => query(key === adminId ? manager : globalAdmin);
require('./utils/db_manager').connectDBByLocation = async()=>conn;
conn.model = name => (conn.models[name] ||= {});
const writes=[];
conn.models.Category={findById:()=>query({_id:category})};
conn.models.Commission={
  bulkWrite:async ops=>writes.push(ops), deleteMany:async filter=>writes.push(filter),
  find:()=>query([])
};
const { deliveryScope } = require('./middleware/deliveryScope');
const app = express();
app.use(express.json());
app.use(require('./middleware/tenant'));
app.use(deliveryScope);
app.get('/api/session', (req,res)=>res.json({global:req.globalAdmin}));
app.use('/api/products',require('./routes/products'));
app.use('/api/orders',require('./routes/orders'));
app.use('/api/commissions',require('./routes/commissions'));
async function run(server) {
  const find = rules => findCategoryCommission(rules, category, 'BAG','kg',pin,{locationId:city});
  for (const change of [{locationId:null},{locationId:other},{pincode:'All'},{pincode:'560002'},{categoryId:id()},{unit:'G'},{unit:'LTR'},{commissionStatus:'Inactive'}]) {
    assert.equal(find([{...rule,...change}]),null);
  }
  assert.equal(find([rule]),rule);
  assert.equal(applyCommission(product,[rule],'560002',{locationId:city}).b2b[0].price,105);
  const disabled = {models:{Pincode:{find:()=>query([]), countDocuments:async()=>1}}};
  assert.equal((await getActivePincodesForLocation(disabled,{_id:city,pincode:pin})).codeSet.size,0);
  async function request(path,status=200,body,headers={},method=body?'POST':'GET') {
    const claims = headers.fixture === 'admin' ? {id:adminId, locationId:city} :
      headers.fixture === 'global' ? {id:superId} : {id:user._id,role:'b2b',homeDbName:conn.name,locationId:city};
    const token = jwt.sign(claims,process.env.JWT_SECRET);
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{
      headers:{authorization:'Bearer '+token,'content-type':'application/json','x-location':city,'x-pincode':pin,...headers},method,body:JSON.stringify(body)
    });
    const data=await response.json();
    assert.equal(response.status,status,path+' '+JSON.stringify(data).slice(0,240));
    return data;
  }
  await request('products',400,undefined,{'x-tenant-id':other});
  await request('session',403,undefined,{fixture:'admin','x-location':'global'});
  assert.equal((await request('session',200,undefined,{fixture:'global','x-location':'global'})).global,true);
  for(const headers of [{'x-location':'global'},{'x-pincode':'560002'}]) await request('products',403,undefined,headers);
  await request('products?locationId='+other,403);
  const list=await request('products?search=rice');
  assert.deepEqual(list.map(p=>p._id),[product._id]);
  assert.equal(list[0].b2b[0].price,126);
  assert.equal(list[0].b2b[0].priceTiers[0].price,115.5);
  assert.equal((await request('products/'+product._id)).b2b[0].price,126);
  await request('products/'+invalid._id,404);
  await request('products/'+invalid._id+'/pricing',404);
  await request('products/calculate-price',404,{productId:invalid._id,quantity:1});
  assert.equal((await request('products/'+product._id+'/pricing?variantSize=10%20KG')).unitCustomerPrice,126);
  const order = p=>({items:[{productId:p._id,quantity:2,variantSize:'10 KG',price:1}],shippingAddress:user.b2bDeliveryAddress,userId:user._id});
  await request('orders/validate-cart',400,order(invalid));
  await request('orders/delivery-quote',404,order(invalid));
  await request('orders',404,order(invalid));
  await request('orders',409,{...order(product),totalAmount:1});
  await request('orders',403,{...order(product),shippingAddress:{pincode:'560002'}});
  assert.equal((await request('orders/validate-cart',200,order(product))).validatedItems[0].totalAmount,252);
  const tierOrder=order(product);
  tierOrder.items[0].quantity=5;
  assert.equal((await request('orders/delivery-quote',200,tierOrder)).totalAmount,577.5);
  assert.equal((await request('orders/delivery-quote',200,order(product))).totalAmount,252);
  const admin={fixture:'admin'};
  await request('commissions/category/'+category,403,{commissions:[]},{},'PUT');
  const saveRules=(body,status)=>request('commissions/category/'+category,status,body,admin,'PUT');
  await saveRules({commissions:[]},400);
  await saveRules({pincode:'575001',commissions:[]},400);
  await saveRules({pincode:pin,commissions:[{...rule,pincode:'560002'}]},400);
  assert.equal(writes.length,0);
  await saveRules({pincode:pin,commissions:[rule]},200);
  assert.equal(writes[0][0].updateOne.filter.locationId,city);
  assert.equal(writes[0][0].updateOne.filter.pincode,pin);
  assert.deepEqual(writes[1].pincode,{$in:[pin]});
  assert.equal(writes[1].locationId,city);
  const preview={...order(product),preview:true};
  assert.equal((await request('orders/admin/create',200,preview,admin)).totalAmount,252);
  assert.equal((await request('orders/admin/'+id()+'/items',200,preview,admin,'PUT')).totalAmount,252);
  user.b2bDeliveryAddress.pincode='560002';
  await request('products',403);
  assert.equal((await request('products',200,undefined,{'x-pincode':'560002'}))[0].b2b[0].price,105);
  console.log('Delivery isolation and pricing regression suite passed');
}
const server=app.listen(0,'127.0.0.1',()=>run(server).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)}));
