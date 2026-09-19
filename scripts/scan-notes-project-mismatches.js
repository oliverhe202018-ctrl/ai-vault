/**
 * scan-notes-project-mismatches.js
 * Readonly full scan of notes table (4161 notes) with Leave-One-Out (LOO) profile computation.
 * Generates:
 * 1. notes_full_scan.json
 * 2. mismatch_high_confidence.json
 * 3. mismatch_medium_confidence.json
 * 4. mismatch_low_or_none.json
 * 5. sample_high_confidence_mismatches.json
 */
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('../store');
const { buildProjectProfiles, inferProposalProject } = require('../project-resolver');

function getDbHash(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const DB_PATH = path.join(__dirname, '../vault.db');
const beforeHash = getDbHash(DB_PATH);
console.log('[SCAN] Before SHA256:', beforeHash);

const data = store.loadData();
const notes = data.notes;
const projects = data.projects;
console.log("[SCAN] Loaded " + projects.length + " projects and " + notes.length + " notes.");

const profiles = buildProjectProfiles(data);

// Precompute frequencies of keywords and tags per project
const projectTagCounts = new Map();
const projectKwCounts = new Map();

notes.forEach(n => {
  const pid = n.projectId;
  if (!projectTagCounts.has(pid)) projectTagCounts.set(pid, new Map());
  if (!projectKwCounts.has(pid)) projectKwCounts.set(pid, new Map());

  (n.tags || []).forEach(t => {
    const m = projectTagCounts.get(pid);
    m.set(t, (m.get(t) || 0) + 1);
  });

  const words = (n.title || '').split(/[^a-zA-Z0-9_一-龥]+/).filter(w => w.length >= 2);
  words.forEach(w => {
    const m = projectKwCounts.get(pid);
    m.set(w, (m.get(w) || 0) + 1);
  });
});

const fullResults = [];
const mismatchHigh = [];
const mismatchMed = [];
const mismatchLowNone = [];

console.time('[SCAN] Full LOO Inference');

for (let i = 0; i < notes.length; i++) {
  const note = notes[i];
  const pid = note.projectId;
  const prof = profiles.find(p => p.id === pid);

  // Leave-one-out: temporarily remove tags/keywords appearing only in this note for this project
  const removedTags = [];
  const removedKws = [];
  if (prof) {
    (note.tags || []).forEach(t => {
      if (projectTagCounts.get(pid)?.get(t) === 1 && prof.tags.has(t)) {
        prof.tags.delete(t);
        removedTags.push(t);
      }
    });
    const words = (note.title || '').split(/[^a-zA-Z0-9_一-龥]+/).filter(w => w.length >= 2);
    words.forEach(w => {
      if (projectKwCounts.get(pid)?.get(w) === 1 && prof.keywords.has(w)) {
        prof.keywords.delete(w);
        removedKws.push(w);
      }
    });
  }

  // Official inference call with standard thresholds
  const res = inferProposalProject(data, {
    title: note.title,
    tags: note.tags
  }, {
    profiles,
    highThreshold: 20,
    highMargin: 8,
    medThreshold: 14,
    medMargin: 4
  });

  // Restore profiles
  if (prof) {
    removedTags.forEach(t => prof.tags.add(t));
    removedKws.forEach(w => prof.keywords.add(w));
  }

  const isMatch = (res.projectId === note.projectId);
  const record = {
    note_id: note.id,
    title: note.title,
    current_project_id: note.projectId,
    inferred_project_id: res.projectId,
    inferred_project_name: res.projectName,
    confidence: res.confidence,
    score: res.score,
    margin: res.margin,
    reason: res.reason,
    is_match: isMatch,
    tags: note.tags || [],
    created_at: note.createdAt,
    updated_at: note.updatedAt
  };

  fullResults.push(record);

  if (!isMatch) {
    if (res.confidence === 'high') {
      mismatchHigh.push(record);
    } else if (res.confidence === 'medium') {
      mismatchMed.push(record);
    } else {
      mismatchLowNone.push(record);
    }
  }
}

console.timeEnd('[SCAN] Full LOO Inference');

console.log("[SCAN] Total notes: " + fullResults.length);
console.log("  - Consistent Matches: " + (fullResults.length - mismatchHigh.length - mismatchMed.length - mismatchLowNone.length));
console.log("  - Mismatch High: " + mismatchHigh.length);
console.log("  - Mismatch Medium: " + mismatchMed.length);
console.log("  - Mismatch Low/None: " + mismatchLowNone.length);

// Write JSON artifacts
fs.writeFileSync('notes_full_scan.json', JSON.stringify(fullResults, null, 2), 'utf8');
fs.writeFileSync('mismatch_high_confidence.json', JSON.stringify(mismatchHigh, null, 2), 'utf8');
fs.writeFileSync('mismatch_medium_confidence.json', JSON.stringify(mismatchMed, null, 2), 'utf8');
fs.writeFileSync('mismatch_low_or_none.json', JSON.stringify(mismatchLowNone, null, 2), 'utf8');

// Deterministic PRNG for random sampling
function seededRandom(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return function() {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

const rng = seededRandom(20260919);
const shuffledHigh = [...mismatchHigh].sort(() => rng() - 0.5);
const sampledHigh = shuffledHigh.slice(0, 10);
fs.writeFileSync('sample_high_confidence_mismatches.json', JSON.stringify(sampledHigh, null, 2), 'utf8');
console.log("[SCAN] Saved sample_high_confidence_mismatches.json (10 items, seed=20260919).");

const afterHash = getDbHash(DB_PATH);
console.log('[SCAN] After SHA256:', afterHash);
console.log('[SCAN] Hash Match (DB Unaltered):', beforeHash === afterHash);
