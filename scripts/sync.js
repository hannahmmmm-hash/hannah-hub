#!/usr/bin/env node
// Hannah Hub — Morning Library Sync
// Reads data/library.json, calls Claude API to scan for new items, updates Supabase.
// Required env vars: ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_KEY

const fs = require('fs');
const path = require('path');

const { ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_KEY } = process.env;

if (!ANTHROPIC_API_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Missing required env vars: ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_KEY');
  process.exit(1);
}

const LIB_PATH = path.join(__dirname, '../data/library.json');

async function callClaude(userMessage, systemMessage) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 2000,
      system: systemMessage,
      messages: [{ role: 'user', content: userMessage }],
    }),
  });
  if (!res.ok) throw new Error(`Claude API error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.content?.[0]?.text ?? '';
}

async function supabaseSave(key, value) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/hannah_hub`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates',
    },
    body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) throw new Error(`Supabase error saving ${key}: ${res.status} ${await res.text()}`);
}

function parseJsonFromResponse(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`\n🌅 Hannah Hub Morning Sync — ${startedAt}\n`);

  const library = JSON.parse(fs.readFileSync(LIB_PATH, 'utf8'));
  const { skills, integrations, styles, claude_code_builtin_skills } = library;

  console.log(`📚 Loaded: ${skills.length} skills · ${integrations.length} integrations · ${styles.length} styles`);

  // ── STEP 1: Ask Claude to scan for additions ──────────────────────────────
  const scanPrompt = `Hannah's Claude library current state:

CUSTOM SKILLS (${skills.length}):
${skills.map(s => `- ${s.name} [${s.cat}]: ${s.tl}`).join('\n')}

INTEGRATIONS (${integrations.length}):
${integrations.map(i => `- ${i.name} (${i.type}·${i.category})`).join('\n')}

CLAUDE CODE BUILT-IN SKILLS (${claude_code_builtin_skills.length}):
${claude_code_builtin_skills.map(s => `- ${s.name}`).join('\n')}

Based on your knowledge of Claude Code capabilities and common MCP integrations as of mid-2026:
1. Are there any common Claude Code skills NOT listed above that a power user would likely have?
2. Are there any widely-used MCP integrations (Stripe, Linear, Jira, Airtable, etc.) not yet in the list that might be worth adding?
3. Are there any patterns in the custom skills that suggest a missing skill (e.g. a skill type that should exist but doesn't)?

Return ONLY valid JSON:
{
  "potential_new_skills": [
    {"id": "kebab-id", "name": "skill-name", "cat": "design|audit|intelligence|workflow", "tl": "one-line tagline", "bdg": "b-active", "bdgL": "Active", "desc": "description", "inv": "invocation trigger", "uc": [], "vs": [], "tags": [], "source": "auto-detected"}
  ],
  "potential_new_integrations": [
    {"id": "kebab-id", "name": "Name", "desc": "what it does", "type": "MCP", "category": "Category", "status": "b-active", "statusL": "Connected", "tags": ["MCP", "Category"], "source": "auto-detected"}
  ],
  "scan_notes": "brief summary"
}`;

  let scanResult = { potential_new_skills: [], potential_new_integrations: [], scan_notes: 'Scan complete — no additions suggested.' };

  try {
    console.log('🔍 Calling Claude API for library scan...');
    const raw = await callClaude(scanPrompt, 'You are a precise JSON-returning assistant for Hannah\'s Claude library. Return only valid JSON, no markdown fences.');
    const parsed = parseJsonFromResponse(raw);
    if (parsed) {
      scanResult = parsed;
      console.log(`✓ Scan complete: ${scanResult.scan_notes}`);
    } else {
      console.warn('⚠ Could not parse Claude response as JSON, skipping scan additions');
    }
  } catch (err) {
    console.warn('⚠ Claude scan failed:', err.message, '— continuing with existing data');
  }

  // ── STEP 2: Merge in any new items (no duplicates) ────────────────────────
  const existingSkillIds = new Set(skills.map(s => s.id));
  const existingIntegrationIds = new Set(integrations.map(i => i.id));

  const newSkills = (scanResult.potential_new_skills || []).filter(s => !existingSkillIds.has(s.id));
  const newIntegrations = (scanResult.potential_new_integrations || []).filter(i => !existingIntegrationIds.has(i.id));

  const updatedSkills = [...skills, ...newSkills];
  const updatedIntegrations = [...integrations, ...newIntegrations];

  if (newSkills.length) console.log(`✨ New skills: ${newSkills.map(s => s.name).join(', ')}`);
  if (newIntegrations.length) console.log(`✨ New integrations: ${newIntegrations.map(i => i.name).join(', ')}`);
  if (!newSkills.length && !newIntegrations.length) console.log('✓ No new items — library is current');

  // ── STEP 3: Push everything to Supabase ──────────────────────────────────
  const syncMeta = {
    synced_at: startedAt,
    skills_count: updatedSkills.length,
    integrations_count: updatedIntegrations.length,
    styles_count: styles.length,
    new_skills_added: newSkills.length,
    new_integrations_added: newIntegrations.length,
    scan_notes: scanResult.scan_notes,
  };

  console.log('\n📤 Syncing to Supabase...');
  await Promise.all([
    supabaseSave('hh-skills', updatedSkills),
    supabaseSave('hh-integrations', updatedIntegrations),
    supabaseSave('hh-styles', styles),
    supabaseSave('hh-sync-meta', syncMeta),
  ]);
  console.log('✅ Supabase updated');

  // ── STEP 4: Write back to library.json if anything was added ─────────────
  if (newSkills.length || newIntegrations.length) {
    const updated = { ...library, skills: updatedSkills, integrations: updatedIntegrations, last_updated: startedAt };
    fs.writeFileSync(LIB_PATH, JSON.stringify(updated, null, 2));
    console.log('📝 library.json updated — commit will follow');
  }

  console.log(`\n🌅 Done — ${updatedSkills.length} skills · ${updatedIntegrations.length} integrations · synced at ${startedAt}\n`);
}

main().catch(err => {
  console.error('\n❌ Sync failed:', err.message);
  process.exit(1);
});
