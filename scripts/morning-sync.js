#!/usr/bin/env node
'use strict';

/**
 * Hannah Hub — Morning Library Sync
 *
 * Full mode (Claude Code session): scans /mnt/skills/user/ for new skills,
 * runs `claude mcp list` to detect new MCP integrations, updates library-data.json.
 *
 * CI mode (GitHub Actions): updates lastSync timestamp only.
 *
 * Usage:
 *   node scripts/morning-sync.js           # full scan
 *   node scripts/morning-sync.js --ci      # timestamp update only
 *   node scripts/morning-sync.js --dry-run # print diff without writing
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA_FILE = path.join(ROOT, 'library-data.json');
const SKILLS_PATH = '/mnt/skills/user';

const CI_MODE = process.argv.includes('--ci') || process.env.CI === 'true';
const DRY_RUN = process.argv.includes('--dry-run');

// ── LOAD CURRENT DATA ──
let data = {
  lastSync: null,
  version: '4.1',
  knownSkillIds: [],
  knownIntegrationNames: [],
  newSkills: [],
  newIntegrations: [],
  syncLog: []
};

if (fs.existsSync(DATA_FILE)) {
  try {
    data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    console.warn('⚠ Could not parse library-data.json, using defaults');
  }
}

const summary = {
  newSkills: [],
  newIntegrations: [],
  mode: CI_MODE ? 'ci' : 'full',
  timestamp: new Date().toISOString()
};

// ── SKIP IF RECENTLY SYNCED (< 6h) ──
if (!CI_MODE && !DRY_RUN && data.lastSync) {
  const hoursSince = (Date.now() - new Date(data.lastSync)) / 3600000;
  if (hoursSince < 6) {
    console.log(`Synced ${hoursSince.toFixed(1)}h ago — skipping full scan (next in ${(6 - hoursSince).toFixed(1)}h)`);
    process.exit(0);
  }
}

// ── FULL SCAN MODE ──
if (!CI_MODE) {
  console.log('Hannah Hub — Morning Library Sync\n');

  // ── SCAN SKILLS ──
  console.log(`Scanning skills at ${SKILLS_PATH}...`);
  if (fs.existsSync(SKILLS_PATH)) {
    let dirs;
    try {
      dirs = fs.readdirSync(SKILLS_PATH).filter(d => {
        try { return fs.statSync(path.join(SKILLS_PATH, d)).isDirectory(); } catch { return false; }
      });
    } catch (e) {
      dirs = [];
      console.warn(`  Could not read skills dir: ${e.message}`);
    }

    console.log(`  Found ${dirs.length} skill directories`);

    dirs.forEach(skillDir => {
      // Already in library
      if (data.knownSkillIds.includes(skillDir)) return;
      // Already flagged as new
      if ((data.newSkills || []).find(s => s.id === skillDir)) return;

      const skillMdPath = path.join(SKILLS_PATH, skillDir, 'SKILL.md');
      if (!fs.existsSync(skillMdPath)) return;

      const content = fs.readFileSync(skillMdPath, 'utf8');
      const skill = parseSkillMd(skillDir, content);
      data.newSkills = data.newSkills || [];
      data.newSkills.push(skill);
      summary.newSkills.push(skillDir);
      console.log(`  ✦ New skill: ${skillDir}`);
    });
  } else {
    console.log(`  Skills path not found (${SKILLS_PATH}) — skipping skill scan`);
  }

  // ── SCAN MCP INTEGRATIONS ──
  console.log('\nScanning MCP integrations...');
  try {
    const mcpOutput = execSync('claude mcp list 2>/dev/null', {
      encoding: 'utf8',
      timeout: 8000,
      cwd: ROOT
    });
    const mcpLines = mcpOutput.split('\n').filter(l => l.trim() && !l.startsWith('#'));
    console.log(`  Found ${mcpLines.length} MCP entries`);

    mcpLines.forEach(line => {
      const serverName = extractMcpName(line);
      if (!serverName) return;
      const known = (data.knownIntegrationNames || []).some(
        n => n.toLowerCase() === serverName.toLowerCase()
      );
      const alreadyNew = (data.newIntegrations || []).find(
        i => i.name.toLowerCase() === serverName.toLowerCase()
      );
      if (known || alreadyNew) return;

      const integration = {
        name: serverName,
        desc: `MCP server: ${serverName} — detected via morning sync`,
        type: 'MCP'
      };
      data.newIntegrations = data.newIntegrations || [];
      data.newIntegrations.push(integration);
      summary.newIntegrations.push(serverName);
      console.log(`  ⬡ New integration: ${serverName}`);
    });
  } catch (e) {
    console.log('  claude mcp list not available — skipping integration scan');
  }
}

// ── UPDATE TIMESTAMP AND LOG ──
data.lastSync = summary.timestamp;
data.syncLog = data.syncLog || [];
data.syncLog.unshift({
  date: summary.timestamp,
  mode: summary.mode,
  scanned: !CI_MODE,
  newSkills: summary.newSkills,
  newIntegrations: summary.newIntegrations
});
if (data.syncLog.length > 60) data.syncLog = data.syncLog.slice(0, 60);

// ── SAVE ──
if (!DRY_RUN) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  console.log(`\n✓ library-data.json updated`);
} else {
  console.log('\n[dry-run] Would write library-data.json:');
  console.log(JSON.stringify({ newSkills: data.newSkills, newIntegrations: data.newIntegrations, lastSync: data.lastSync }, null, 2));
}

// ── SUMMARY ──
const newCount = summary.newSkills.length + summary.newIntegrations.length;
console.log(`\nSync complete [${summary.mode}] — ${new Date(summary.timestamp).toLocaleString()}`);
console.log(`  New skills: ${summary.newSkills.length}${summary.newSkills.length ? ' — ' + summary.newSkills.join(', ') : ''}`);
console.log(`  New integrations: ${summary.newIntegrations.length}${summary.newIntegrations.length ? ' — ' + summary.newIntegrations.join(', ') : ''}`);
console.log(`  Known: ${data.knownSkillIds.length} skills · ${data.knownIntegrationNames.length} integrations`);

if (newCount > 0) {
  console.log(`\n✦ ${newCount} new item(s) queued — open Hannah Hub to review`);
  process.exit(0);
} else {
  console.log('\n  Library is current — no new items found');
  process.exit(0);
}

// ── HELPERS ──

function parseSkillMd(id, content) {
  const lines = content.split('\n');

  // Determine category from id
  let cat = 'workflow';
  if (/design|style|theme|layout|ui|ux|visual|frontend/.test(id)) cat = 'design';
  else if (/audit|review|check|quality/.test(id)) cat = 'audit';
  else if (/dashboard|intelligence|analytics|search|data/.test(id)) cat = 'intelligence';

  // Extract first meaningful paragraph as description
  let desc = '';
  let pastFirstHeading = false;
  for (const line of lines) {
    if (line.startsWith('#')) { pastFirstHeading = true; continue; }
    if (pastFirstHeading && line.trim() && !line.startsWith('>') && !line.startsWith('-')) {
      desc = line.trim().replace(/\*\*/g, '').substring(0, 220);
      break;
    }
  }

  // Extract invocation line
  let inv = `Invoke with /${id} or say "${id}"`;
  const invMatch = content.match(/(?:trigger|invoke|activation|when to (?:use|invoke))[:\s]+([^\n]{10,})/i);
  if (invMatch) inv = invMatch[1].trim().substring(0, 180);

  // Extract tags from content keywords
  const tags = ['Auto-detected'];
  if (content.toLowerCase().includes('react')) tags.push('React');
  if (content.toLowerCase().includes('notion')) tags.push('Notion');
  if (content.toLowerCase().includes('figma')) tags.push('Figma');

  return {
    id,
    name: id,
    cat,
    tl: `${id} — auto-detected · review in Hub`,
    bdg: 'b-prog',
    bdgL: 'New',
    file: `/mnt/skills/user/${id}/SKILL.md`,
    desc: desc || `Custom skill: ${id}. Open the SKILL.md to see full details.`,
    inv,
    uc: [
      {
        t: `New skill detected: ${id}`,
        tx: 'This skill was auto-detected by the morning sync. Click "View SKILL.md" above to read its full contents and update this entry.'
      }
    ],
    vs: [],
    tags
  };
}

function extractMcpName(line) {
  // Only match lines that look like MCP server entries:
  //   "server-name: /path/to/binary"
  //   "server-name (connected)"
  //   "server-name - description"
  const structured = line.match(/^([a-zA-Z][a-zA-Z0-9_\-\.]{2,})\s*(?::|–|-|\()/);
  if (!structured) return null;
  const name = structured[1].trim();
  // Filter out common English words that aren't server names
  const blocklist = ['no', 'yes', 'error', 'found', 'not', 'none', 'the', 'mcp', 'server',
                     'servers', 'connected', 'available', 'configured', 'true', 'false'];
  if (blocklist.includes(name.toLowerCase())) return null;
  return name;
}
