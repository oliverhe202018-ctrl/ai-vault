#!/usr/bin/env node
const { runLowValueScan } = require('../low-value-scan');

const result = runLowValueScan({
  days: process.env.AI_VAULT_LOW_VALUE_DAYS || 30,
  maxHitCount: process.env.AI_VAULT_LOW_VALUE_MAX_HITS || 1
});
console.log(JSON.stringify({
  cutoff: result.cutoff,
  candidateCount: result.candidates.length,
  proposals: result.proposals
}, null, 2));
