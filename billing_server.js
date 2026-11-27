'use strict';

// Root shim: lets a host whose working directory is the repo root run
// `node billing_server.js` (Render/Railway default) without a root-dir setting.
//
// billing/billing_server.js only auto-listens when it is the entry module, so
// requiring it here returns the server and we start it ourselves.

const { server } = require('./billing/billing_server.js');

const PORT = Number(process.env.PORT || 8787);
server.listen(PORT, () => {
  console.log(`Aegis-MCP billing (root shim) listening on :${PORT}`);
});
