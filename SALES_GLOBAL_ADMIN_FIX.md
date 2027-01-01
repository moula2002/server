# Sales B2B Customers & Orders — "Global administrator required" Root Cause & Fix

## 1. Error Observed
```text
Error fetching sales customers: Exception: Global administrator required
```

## 2. Root Cause Analysis

1. **Strict Global Admin guard inside `aggregateGET` (`server/utils/aggregator.js`)**
   - `aggregateGET` throws `new Error('Global administrator required')` whenever `req?.globalAdmin` is falsy:
     ```js
     if (!req?.globalAdmin) throw new Error('Global administrator required');
     ```
2. **How `req.globalAdmin` is assigned (`server/middleware/auth.js`)**
   - In `protect`, `req.globalAdmin` is set only for unassigned super admins:
     ```js
     req.globalAdmin = ['super_admin', 'superadmin'].includes(account.role) && !account.locationId;
     ```
   - For an authenticated Sales Executive (`account.role === 'sales'`), `req.globalAdmin` is always `false`.
3. **Sales routes calling `aggregateGET` unconditionally for `role === 'sales'` (`server/routes/sales.js`)**
   - **`GET /api/sales/b2b-customers`**: When `req.user?.role === 'sales'`, after querying the active branch `UserModel`, the route called:
     ```js
     const acrossBranches = await aggregateGET('User', req, assigned, [], fields);
     ```
   - **`GET /api/sales/b2b-orders`**: When `req.user.role === 'sales'`, the route called:
     ```js
     const branchOrders = await aggregateGET('Order', req, filter, salesPopulate, otpSelect, { createdAt: -1 });
     ```
   - Because `req.globalAdmin` is `false` for `role === 'sales'`, `aggregateGET` immediately threw `Error('Global administrator required')`, which the route caught and returned as HTTP `500` (`{ "message": "Global administrator required" }`), causing the client to report `Error fetching sales customers: Exception: Global administrator required`.

## 3. Changes Made

### A. `server/utils/aggregator.js`
- Kept `aggregateGET(...)` strictly restricted to `req?.globalAdmin` (`if (!req?.globalAdmin) throw new Error('Global administrator required');`) so no unrelated cross-tenant admin endpoint is weakened.
- Extracted the shared cross-tenant query logic into an internal helper `executeCrossTenantQuery(...)`.
- Added and exported `aggregateForSalesAssociate(modelName, req, query, populate, select, sort)`:
  - Requires `req?.user?.role === 'sales'` and a valid `req?.user?._id`.
  - Restricts allowed models strictly to `'User'` and `'Order'`.
  - Forces `salesAssociateId: req.user._id` (and `role: 'b2b'` for `'User'`) on the query so a sales executive can only fetch their own assigned B2B customers and their own placed B2B orders across branches.

### B. `server/routes/sales.js`
- Imported `aggregateForSalesAssociate` alongside `aggregateGET` from `../utils/aggregator`.
- Updated `GET /api/sales/b2b-customers` (`req.user.role === 'sales'` branch) to call `aggregateForSalesAssociate('User', req, assigned, [], fields)` instead of `aggregateGET(...)`.
- Updated `GET /api/sales/b2b-orders` (`req.user.role === 'sales'` branch) to call `aggregateForSalesAssociate('Order', req, filter, salesPopulate, otpSelect, { createdAt: -1 })` instead of `aggregateGET(...)`.

## 4. Verification Results

- **Syntax Checks:**
  - `node -c utils/aggregator.js` — passed.
  - `node -c routes/sales.js` — passed.
- **Security Guard & Regression Tests:**
  - `node test_delivery_scope.cjs` — passed (`Delivery isolation and pricing regression suite passed`).
  - Confirmed `aggregateGET('User', { globalAdmin: false })` still rejects with `Global administrator required`.
  - Confirmed `aggregateForSalesAssociate` rejects non-`sales` roles (`Sales associate access required`) and disallowed models such as `'Seller'` (`Model Seller is not permitted for sales cross-branch lookup`).
- **Offline Endpoint Harness Verification:**
  - Verified `GET /api/sales/b2b-customers` and `GET /api/sales/b2b-orders` with a `role: 'sales'` JWT and branch context both return `200 OK` with expected customer/order payloads.
