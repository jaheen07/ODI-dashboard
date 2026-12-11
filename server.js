// ICC ODI batsman dashboard API.
// Reads 5 BigQuery tables, joins them, and returns one JSON payload at /api/dashboard.
// Auth to BigQuery uses the Cloud Run service account. There is no key file.

const express = require('express');
const path = require('path');
const { BigQuery } = require('@google-cloud/bigquery');

const PROJECT_ID = process.env.PROJECT_ID;
const DATASET = process.env.DATASET || 'cricket_dataset';
const BQ_LOCATION = process.env.BQ_LOCATION || 'US';
const CACHE_SECONDS = Number(process.env.CACHE_SECONDS || 300);
const DEBUG = process.env.DEBUG === '1';

const TABLES = {
  ranking: process.env.TABLE_RANKING || 'icc_odi_batsman_ranking',
  country: process.env.TABLE_COUNTRY || 'country_dim',
  player: process.env.TABLE_PLAYER || 'player_dim',
  tier: process.env.TABLE_TIER || 'tier_dim',
  band: process.env.TABLE_BAND || 'points_band_dim',
};

if (!PROJECT_ID) {
  console.error('Missing env var PROJECT_ID');
  process.exit(1);
}

const bigquery = new BigQuery({ projectId: PROJECT_ID });
const ref = (name) => `\`${PROJECT_ID}.${DATASET}.${name}\``;

// One row per player, all supporting tables joined on.
// SAFE_CAST keeps this working whether rank/points were loaded as text or numbers.
const PLAYER_SQL = `
WITH base AS (
  SELECT
    SAFE_CAST(rank AS INT64)   AS rank,
    name,
    country,
    SAFE_CAST(points AS INT64) AS points
  FROM ${ref(TABLES.ranking)}
)
SELECT
  b.rank, b.name, b.country, b.points,
  MAX(b.points) OVER () - b.points                                AS gap_to_no1,
  LAG(b.points) OVER (ORDER BY b.rank) - b.points                 AS gap_to_above,
  ROUND(b.points / MAX(b.points) OVER () * 100, 1)                AS pct_of_no1,
  ROW_NUMBER() OVER (PARTITION BY b.country ORDER BY b.rank)      AS rank_in_country,
  t.rank_tier, t.tier_order,
  pb.points_band, pb.band_order,
  c.region, c.icc_status, c.country_code,
  p.batting_hand, p.batting_position, p.primary_role,
  SAFE_CAST(p.is_wicketkeeper AS BOOL)                            AS is_wicketkeeper,
  DATE_DIFF(CURRENT_DATE(), SAFE_CAST(p.date_of_birth AS DATE), YEAR) AS age
FROM base b
LEFT JOIN ${ref(TABLES.tier)} t
  ON b.rank BETWEEN SAFE_CAST(t.rank_from AS INT64) AND SAFE_CAST(t.rank_to AS INT64)
LEFT JOIN ${ref(TABLES.band)} pb
  ON b.points BETWEEN SAFE_CAST(pb.points_from AS INT64) AND SAFE_CAST(pb.points_to AS INT64)
LEFT JOIN ${ref(TABLES.country)} c ON b.country = c.country
LEFT JOIN ${ref(TABLES.player)} p  ON b.name = p.name AND b.country = p.country
ORDER BY b.rank
`;

const sum = (a) => a.reduce((s, x) => s + x, 0);
const avg = (a) => (a.length ? sum(a) / a.length : 0);
const round1 = (n) => Math.round(n * 10) / 10;
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function groupBy(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r) ?? 'Unknown';
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

function build(rows) {
  const points = rows.map((r) => r.points);
  const top = rows[0] || {};
  const summary = {
    players: rows.length,
    countries: new Set(rows.map((r) => r.country)).size,
    top_points: Math.max(...points),
    lowest_points: Math.min(...points),
    points_spread: Math.max(...points) - Math.min(...points),
    avg_points: round1(avg(points)),
    median_points: median(points),
    top10_share: rows.length ? round1((rows.filter((r) => r.rank <= 10).length / rows.length) * 100) : 0,
    leader: top.name || null,
    leader_country: top.country || null,
  };

  const byCountry = [...groupBy(rows, (r) => r.country)].map(([country, rs]) => ({
    country,
    country_code: rs[0].country_code,
    region: rs[0].region,
    players: rs.length,
    top10: rs.filter((r) => r.rank <= 10).length,
    best_rank: Math.min(...rs.map((r) => r.rank)),
    avg_points: round1(avg(rs.map((r) => r.points))),
    top_points: Math.max(...rs.map((r) => r.points)),
    total_points: sum(rs.map((r) => r.points)),
  })).sort((a, b) => b.total_points - a.total_points);

  const byRegion = [...groupBy(rows, (r) => r.region)].map(([region, rs]) => ({
    region,
    players: rs.length,
    avg_points: round1(avg(rs.map((r) => r.points))),
    total_points: sum(rs.map((r) => r.points)),
  })).sort((a, b) => b.total_points - a.total_points);

  const byTier = [...groupBy(rows, (r) => r.rank_tier)].map(([rank_tier, rs]) => ({
    rank_tier,
    tier_order: rs[0].tier_order,
    players: rs.length,
    avg_points: round1(avg(rs.map((r) => r.points))),
  })).sort((a, b) => (a.tier_order ?? 99) - (b.tier_order ?? 99));

  const byBand = [...groupBy(rows, (r) => r.points_band)].map(([points_band, rs]) => ({
    points_band,
    band_order: rs[0].band_order,
    players: rs.length,
  })).sort((a, b) => (a.band_order ?? 99) - (b.band_order ?? 99));

  const byHand = [...groupBy(rows, (r) => r.batting_hand)].map(([batting_hand, rs]) => ({
    batting_hand,
    players: rs.length,
    avg_points: round1(avg(rs.map((r) => r.points))),
  }));

  const missingPlayerInfo = rows.filter((r) => !r.batting_hand).map((r) => r.name);

  return { summary, players: rows, byCountry, byRegion, byTier, byBand, byHand, missingPlayerInfo };
}

let cache = { at: 0, data: null };

async function loadDashboard() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_SECONDS * 1000) return cache.data;
  const [rows] = await bigquery.query({ query: PLAYER_SQL, location: BQ_LOCATION });
  const data = { ...build(rows), generatedAt: new Date().toISOString() };
  cache = { at: now, data };
  return data;
}

const app = express();

app.get('/healthz', (_req, res) => res.send('ok'));

app.get('/api/dashboard', async (_req, res) => {
  try {
    const data = await loadDashboard();
    res.set('Cache-Control', 'public, max-age=60');
    res.json(data);
  } catch (err) {
    console.error('BigQuery query failed:', err);
    res.status(500).json({ error: 'query_failed', detail: DEBUG ? String(err.message) : undefined });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`Dashboard API listening on ${port}`));
