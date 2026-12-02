'use strict';

// Process entry point (`npm start` / `node server.js`). All logic lives in src/.
const { main } = require('./src/main');

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
