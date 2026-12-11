# OCI Indonesia Safelife

Render-ready Web Service for the SWC & Safelife inventory dashboard.

The frontend is served locally by `server.mjs`. Both `/api/online` and `/api/offline` read their data directly from Google Sheets (CSV export). Online inventory (stock, expiry batches, risk) comes from the "SWC Online" tab of the online spreadsheet; SKUs with stock > 0 are included, plus SKUs with stock 0 that have qty in the way (In the way tab). The spreadsheets must stay viewable by anyone with the link.

Qty in the way comes from the "IN THE WAY STOCK" tab (read by gid, so renaming the tab is safe). An optional "ETA" column (dd/mm/yyyy) gives the expected arrival per row; blank cells show as "not known yet". Several rows for the same SKU are summed and listed per ETA in the SKU drawer.
