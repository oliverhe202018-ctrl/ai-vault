// Only launched by the isolated HTTP regression. Never reads an installed token.
if (!process.env.AI_VAULT_DB || !process.env.AI_VAULT_DATA_DIR || !process.env.AI_VAULT_TOKEN) throw new Error('Missing isolated environment');
const app = require('../../server');
app.server.on('listening', () => process.send?.({ port: app.server.address().port }));
