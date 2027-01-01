
const API_BASE = "https://api.football-data.org/v4";
const GOAL_API_BASE = "https://api.goal-api.com/v1";
const TIME_ZONE = "Africa/Kampala";
const CACHE = caches.default;

// BOAZ FOOTBALL SETTINGS
const MAX_HISTORY_MATCHES = 5;
const HISTORY_DAYS = 90;
const MIN_HISTORY_MATCHES = 3;

const HISTORY_CACHE_SECONDS = 86400;
const FIXTURE_CACHE_SECONDS = 120;
const FINISHED_CACHE_SECONDS = 300;
const FINISHED_RETENTION_HOURS = 48;

const GOAL_LIVE_CACHE_SECONDS = 10;
const GOAL_EVENTS_CACHE_SECONDS = 15;

const FIXTURE_DAYS = 7;
const MAX_API_PERIOD_DAYS = 10;
const API_RETRY_LIMIT = 1;

const MODEL_VERSION = "2.0";

const INCLUDED_STATUSES = [
  "SCHEDULED",
  "TIMED",
  "IN_PLAY",
  "PAUSED",
  "SUSPENDED",
  "POSTPONED"
];

const LIVE_STATUSES = ["IN_PLAY", "PAUSED"];

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

// ------------------------------
// GENERAL HELPERS
// ------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function localDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function addDays(dateString, days) {
  const date = new Date(dateString + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) {
    return false;
  }

  const date = new Date(value + "T00:00:00Z");

  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function average(values) {
  if (!values.length) return 0;

  return values.reduce((a, b) => a + b, 0) /
    values.length;
}

function weightedAverage(values) {
  if (!values.length) return 0;

  let total = 0;
  let totalWeight = 0;

  for (let i = 0; i < values.length; i++) {
    const weight = Math.exp(-i * 0.18);
    total += values[i] * weight;
    totalWeight += weight;
  }

  return totalWeight > 0 ? total / totalWeight : 0;
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

// ------------------------------
// CLOUDFLARE CACHE
// ------------------------------

function makeCacheKey(origin, type, from, to) {
  const url = new URL(
    "/__boaz_cache/" +
    type + "/" + from + "/" + to,
    origin
  );

  return url.toString();
}

async function readCache(key) {
  try {
    const response = await CACHE.match(new Request(key));

    if (!response) return null;

    return await response.json();
  } catch {
    return null;
  }
}

async function writeCache(key, data, seconds) {
  try {
    await CACHE.put(
      new Request(key),
      new Response(JSON.stringify(data), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=" + seconds
        }
      })
    );
  } catch {
    // Cache failures must not stop the Worker.
  }
}

// ------------------------------
// FOOTBALL API RATE PROTECTION
// ------------------------------

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function apiFetch(path, token, includeGoals = false) {
  let attempt = 0;

  while (true) {
    const headers = {
      "X-Auth-Token": token,
      "Accept": "application/json"
    };

    if (includeGoals) {
      headers["X-Unfold-Goals"] = "true";
    }

    const response = await fetch(API_BASE + path, {
      method: "GET",
      headers
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok) {
      return data;
    }

    if (response.status === 429 && attempt < API_RETRY_LIMIT) {
      const retryAfter = Number(
        response.headers.get("Retry-After")
      );

      await wait(
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 60000)
          : 15000
      );

      attempt++;
      continue;
    }

    throw new Error(
      "Football API error " +
      response.status +
      ": " +
      (data.message || response.statusText)
    );
  }
}

// ------------------------------
// GOAL API
// ------------------------------

async function goalApiFetch(path, token) {
  if (!token) {
    throw new Error("GOAL_API_KEY secret is missing");
  }

  const response = await fetch(GOAL_API_BASE + path, {
    headers: {
      "Authorization": "Bearer " + token,
      "Accept": "application/json"
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.success === false) {
    throw new Error(
      "GOAL API HTTP " +
      response.status +
      ": " +
      (data.message || response.statusText)
    );
  }

  return data;
}

function unwrapGoalData(response) {
  return response?.data ?? response;
}

function findArray(data, keys) {
  if (Array.isArray(data)) return data;

  if (!data || typeof data !== "object") return [];

  for (const key of keys) {
    if (Array.isArray(data[key])) return data[key];
  }

  if (data.data) return findArray(data.data, keys);

  return [];
}

function getGoalFixturesArray(response) {
  return findArray(unwrapGoalData(response), [
    "fixtures", "matches", "results", "items"
  ]);
}

function getGoalEventsArray(response) {
  return findArray(unwrapGoalData(response), [
    "events", "goals", "items", "results"
  ]);
}

function normalizeTeamName(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|afc|sc|club|football club)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function readTeamName(team) {
  if (typeof team === "string") return team;

  if (!team || typeof team !== "object") return "";

  return team.name ||
    team.teamName ||
    team.team_name ||
    team.displayName ||
    team.shortName ||
    "";
}

function readFixtureTeams(fixture) {
  return {
    home: readTeamName(
      fixture.homeTeam ||
      fixture.home_team ||
      fixture.home ||
      fixture.teams?.home
    ),
    away: readTeamName(
      fixture.awayTeam ||
      fixture.away_team ||
      fixture.away ||
      fixture.teams?.away
    )
  };
}

function readFixtureKickoff(fixture) {
  return fixture.kickoffUtc ||
    fixture.kickoff_utc ||
    fixture.utcDate ||
    fixture.startTime ||
    fixture.start_time ||
    fixture.date ||
    null;
}

function readGoalFixtureId(fixture) {
  return fixture.id ??
    fixture.fixtureId ??
    fixture.fixture_id ??
    fixture.internalId ??
    fixture.internal_id ??
    null;
}

function findMatchingGoalFixture(match, fixtures) {
  const home = normalizeTeamName(match.homeTeam?.name);
  const away = normalizeTeamName(match.awayTeam?.name);

  if (!home || !away) return null;

  const kickoff = new Date(match.utcDate).getTime();

  for (const fixture of fixtures) {
    const teams = readFixtureTeams(fixture);

    if (
      home !== normalizeTeamName(teams.home) ||
      away !== normalizeTeamName(teams.away)
    ) continue;

    const goalKickoff = new Date(
      readFixtureKickoff(fixture)
    ).getTime();

    if (
      Number.isFinite(kickoff) &&
      Number.isFinite(goalKickoff) &&
      Math.abs(kickoff - goalKickoff) > 21600000
    ) continue;

    const id = readGoalFixtureId(fixture);

    if (id !== null) {
      return { id: String(id), fixture };
    }
  }

  return null;
}

// ------------------------------
// GOAL EVENT PARSING
// ------------------------------

function readPersonName(person) {
  if (typeof person === "string") return person;

  if (!person || typeof person !== "object") return null;

  return person.name ||
    person.playerName ||
    person.player_name ||
    person.fullName ||
    person.full_name ||
    null;
}

function readEventMinute(event) {
  const value = event.minute ??
    event.elapsed ??
    event.time?.elapsed ??
    event.time?.minute ??
    null;

  if (typeof value === "number") return value;

  if (typeof value === "string") {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function parseGoalEvents(events) {
  const result = [];

  for (const event of events) {
    if (!event || typeof event !== "object") continue;

    const type = String(
      event.type ||
      event.eventType ||
      event.event_type ||
      event.detail ||
      ""
    ).toLowerCase();

    const scorerObject = event.scorer ||
      event.player ||
      event.goalScorer ||
      event.goal_scorer ||
      event.playerScored ||
      null;

    const scorer = readPersonName(scorerObject);

    if (
      !scorer ||
      !(
        type.includes("goal") ||
        type.includes("penalty") ||
        type.includes("own")
      )
    ) continue;

    const minute = readEventMinute(event);

    const injury = Number(
      event.injuryTime ??
      event.injury_time ??
      event.extraTime ??
      event.extra_time ??
      event.time?.extra
    );

    const injuryTime = Number.isFinite(injury) ? injury : null;

    let minuteLabel = "";

    if (minute !== null) {
      minuteLabel = String(minute);

      if (injuryTime !== null && injuryTime > 0) {
        minuteLabel += "+" + injuryTime;
      }

      minuteLabel += "'";
    }

    const team = event.team ||
      event.teamName ||
      event.team_name ||
      null;

    const assist = event.assist ||
      event.assistPlayer ||
      event.assist_player ||
      null;

    result.push({
      scorer,
      scorerId: scorerObject?.id ?? null,
      team: readTeamName(team) || null,
      teamId: team?.id ?? null,
      minute,
      injuryTime,
      minuteLabel,
      assist: readPersonName(assist),
      assistId: assist?.id ?? null,
      type: event.type || event.detail || "GOAL",
      penalty: type.includes("penalty"),
      ownGoal: type.includes("own"),
      source: "GOAL API"
    });
  }

  return result;
}

// ------------------------------
// GOAL API CACHING
// ------------------------------

async function getGoalLiveFixtures(token, origin) {
  const key = makeCacheKey(
    origin, "goal-live-v2", "live", "live"
  );

  const cached = await readCache(key);

  if (cached?.fixtures) {
    return {
      fixtures: cached.fixtures,
      cached: true,
      error: null
    };
  }

  try {
    const response = await goalApiFetch("/fixtures/live", token);
    const fixtures = getGoalFixturesArray(response);

    await writeCache(key, { fixtures }, GOAL_LIVE_CACHE_SECONDS);

    return { fixtures, cached: false, error: null };
  } catch (error) {
    return {
      fixtures: cached?.fixtures || [],
      cached: Boolean(cached),
      error: error.message
    };
  }
}

async function getGoalFixtureEvents(id, token, origin) {
  const key = makeCacheKey(
    origin, "goal-events-" + id, "live", "live"
  );

  const cached = await readCache(key);

  if (cached?.events) {
    return {
      events: cached.events,
      cached: true,
      error: null
    };
  }

  try {
    const response = await goalApiFetch(
      "/fixtures/" + encodeURIComponent(id) + "/events",
      token
    );

    const events = parseGoalEvents(
      getGoalEventsArray(response)
    );

    await writeCache(key, { events }, GOAL_EVENTS_CACHE_SECONDS);

    return { events, cached: false, error: null };
  } catch (error) {
    return {
      events: cached?.events || [],
      cached: Boolean(cached),
      error: error.message
    };
  }
}

// ------------------------------
// FOOTBALL-DATA GOAL SCORERS
// ------------------------------

function getGoalScorers(match) {
  return safeArray(match.goals)
    .filter(goal =>
      goal.scorer || goal.assist || goal.minute != null
    )
    .map(goal => {
      let minuteLabel = "";

      if (Number.isFinite(goal.minute)) {
        minuteLabel = String(goal.minute);

        if (
          Number.isFinite(goal.injuryTime) &&
          goal.injuryTime > 0
        ) {
          minuteLabel += "+" + goal.injuryTime;
        }

        minuteLabel += "'";
      }

      return {
        scorer: goal.scorer?.name || "Unknown scorer",
        scorerId: goal.scorer?.id ?? null,
        team: goal.team?.name || null,
        teamId: goal.team?.id ?? null,
        minute: goal.minute,
        injuryTime: goal.injuryTime,
        minuteLabel,
        assist: goal.assist?.name || null,
        assistId: goal.assist?.id ?? null,
        type: goal.type || "REGULAR",
        penalty: goal.type === "PENALTY",
        ownGoal: goal.type === "OWN",
        source: "football-data.org"
      };
    });
}

function attachGoalScorers(match) {
  const scorers = getGoalScorers(match);

  return {
    ...match,
    goalScorers: scorers,
    goalScorersAvailable: scorers.length > 0,
    goalScorersSource: scorers.length
      ? "football-data.org"
      : "Not available"
  };
}

// ------------------------------
// MATCH RETRIEVAL
// ------------------------------

async function fetchMatchPeriod(
  token, from, to, status, includeGoals = false
) {
  const params = new URLSearchParams({
    dateFrom: from,
    dateTo: to
  });

  if (status) params.set("status", status);

  return apiFetch(
    "/matches?" + params.toString(),
    token,
    includeGoals
  );
}

async function getFixtures(token, from, to, origin) {
  const key = makeCacheKey(
    origin, "fixtures-v3", from, to
  );

  const cached = await readCache(key);

  if (cached?.matches) {
    return {
      matches: cached.matches,
      cached: true,
      requests: 0
    };
  }

  const all = new Map();
  let requests = 0;

  for (
    let start = from;
    start <= to;
    start = addDays(start, MAX_API_PERIOD_DAYS)
  ) {
    const end = [
      to,
      addDays(start, MAX_API_PERIOD_DAYS - 1)
    ].sort()[0];

    const data = await fetchMatchPeriod(
      token, start, end, null, true
    );

    requests++;

    for (const match of data.matches || []) {
      if (
        INCLUDED_STATUSES.includes(match.status) &&
        match.homeTeam?.id &&
        match.awayTeam?.id
      ) {
        all.set(match.id, match);
      }
    }
  }

  const matches = Array.from(all.values());

  await writeCache(key, { matches }, FIXTURE_CACHE_SECONDS);

  return { matches, cached: false, requests };
}

// ------------------------------
// FINISHED MATCHES
// ------------------------------

async function getFinishedMatches(token, today, origin) {
  const from = addDays(today, -2);

  const key = makeCacheKey(
    origin, "finished-v3", from, today
  );

  const cached = await readCache(key);

  let matches = cached?.matches || [];
  let requests = 0;
  const wasCached = Boolean(cached);

  if (!cached) {
    const data = await fetchMatchPeriod(
      token, from, today, "FINISHED", true
    );

    matches = data.matches || [];
    requests = 1;

    await writeCache(
      key, { matches }, FINISHED_CACHE_SECONDS
    );
  }

  const now = Date.now();
  const retention = FINISHED_RETENTION_HOURS * 3600000;

  const filtered = matches
    .filter(match => {
      const kickoff = new Date(match.utcDate).getTime();

      return (
        match.id &&
        match.status === "FINISHED" &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        Number.isFinite(kickoff) &&
        kickoff <= now &&
        now - kickoff < retention &&
        Number.isFinite(match.score?.fullTime?.home) &&
        Number.isFinite(match.score?.fullTime?.away)
      );
    })
    .map(attachGoalScorers)
    .sort((a, b) =>
      new Date(b.utcDate) - new Date(a.utcDate)
    );

  return {
    matches: filtered,
    cached: wasCached,
    requests
  };
}

// ------------------------------
// HISTORICAL MATCHES
// ------------------------------

async function getHistory(token, from, to, origin) {
  const key = makeCacheKey(
    origin, "history-v3", from, to
  );

  const cached = await readCache(key);

  if (cached?.matches) {
    return {
      matches: cached.matches,
      cached: true,
      requests: 0
    };
  }

  const all = new Map();
  let requests = 0;

  for (
    let start = from;
    start <= to;
    start = addDays(start, MAX_API_PERIOD_DAYS)
  ) {
    const end = [
      to,
      addDays(start, MAX_API_PERIOD_DAYS - 1)
    ].sort()[0];

    const data = await fetchMatchPeriod(
      token, start, end, "FINISHED"
    );

    requests++;

    for (const match of data.matches || []) {
      if (
        match.id &&
        match.status === "FINISHED" &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        Number.isFinite(match.score?.fullTime?.home) &&
        Number.isFinite(match.score?.fullTime?.away)
      ) {
        all.set(match.id, match);
      }
    }
  }

  const matches = Array.from(all.values());

  await writeCache(
    key, { matches }, HISTORY_CACHE_SECONDS
  );

  return { matches, cached: false, requests };
}

// ------------------------------
// PREDICTION HISTORY
// ------------------------------

function buildTeamHistory(matches) {
  const history = {};

  for (const match of matches) {
    const home = String(match.homeTeam.id);
    const away = String(match.awayTeam.id);

    if (!history[home]) history[home] = [];
    if (!history[away]) history[away] = [];

    history[home].push(match);
    history[away].push(match);
  }

  for (const id of Object.keys(history)) {
    history[id].sort(
      (a, b) => new Date(b.utcDate) - new Date(a.utcDate)
    );

    history[id] = history[id].slice(
      0, MAX_HISTORY_MATCHES
    );
  }

  return history;
}

function getRelevantHistory(history, teamId, competitionId) {
  const all = history[String(teamId)] || [];

  const same = all.filter(
    match =>
      String(match.competition?.id) === String(competitionId)
  );

  if (same.length >= MIN_HISTORY_MATCHES) {
    return {
      matches: same,
      source: "same competition"
    };
  }

  return {
    matches: all,
    source: "recent team matches"
  };
}

function calculateLeagueAverages(matches, competitionId) {
  let selected = matches.filter(
    match =>
      String(match.competition?.id) === String(competitionId)
  );

  if (selected.length < 20) selected = matches;

  const home = [];
  const away = [];

  for (const match of selected) {
    const h = match.score.fullTime.home;
    const a = match.score.fullTime.away;

    if (Number.isFinite(h) && Number.isFinite(a)) {
      home.push(h);
      away.push(a);
    }
  }

  return {
    home: Math.max(0.7, average(home)),
    away: Math.max(0.7, average(away)),
    matches: home.length
  };
}

function calculateTeamStats(matches, teamId) {
  const scored = [];
  const conceded = [];
  const homeScored = [];
  const homeConceded = [];
  const awayScored = [];
  const awayConceded = [];

  for (const match of matches) {
    const h = match.score.fullTime.home;
    const a = match.score.fullTime.away;

    if (!Number.isFinite(h) || !Number.isFinite(a)) continue;

    if (String(match.homeTeam.id) === String(teamId)) {
      scored.push(h);
      conceded.push(a);
      homeScored.push(h);
      homeConceded.push(a);
    } else if (String(match.awayTeam.id) === String(teamId)) {
      scored.push(a);
      conceded.push(h);
      awayScored.push(a);
      awayConceded.push(h);
    }
  }

  return {
    played: scored.length,
    scored: weightedAverage(scored),
    conceded: weightedAverage(conceded),
    home: {
      played: homeScored.length,
      scored: weightedAverage(homeScored),
      conceded: weightedAverage(homeConceded)
    },
    away: {
      played: awayScored.length,
      scored: weightedAverage(awayScored),
      conceded: weightedAverage(awayConceded)
    }
  };
}

function venueAverage(venue, overall, played) {
  if (!played) return overall;

  const weight = played / (played + 3);

  return venue * weight + overall * (1 - weight);
}

// ------------------------------
// WEIGHTED POISSON MODEL 2.0
// ------------------------------

function poisson(lambda, goals) {
  let probability = Math.exp(-lambda);

  for (let i = 1; i <= goals; i++) {
    probability *= lambda / i;
  }

  return probability;
}

function makePrediction(
  homeStats,
  awayStats,
  league,
  homeSource,
  awaySource
) {
  if (
    homeStats.played < MIN_HISTORY_MATCHES ||
    awayStats.played < MIN_HISTORY_MATCHES
  ) {
    return {
      available: false,
      reason: "Insufficient recent completed match data",
      homeMatches: homeStats.played,
      awayMatches: awayStats.played
    };
  }

  const ha = venueAverage(
    homeStats.home.scored,
    homeStats.scored,
    homeStats.home.played
  );

  const hd = venueAverage(
    homeStats.home.conceded,
    homeStats.conceded,
    homeStats.home.played
  );

  const aa = venueAverage(
    awayStats.away.scored,
    awayStats.scored,
    awayStats.away.played
  );

  const ad = venueAverage(
    awayStats.away.conceded,
    awayStats.conceded,
    awayStats.away.played
  );

  const expectedHome = clamp(
    league.home *
    clamp(ha / league.home, 0.55, 1.65) *
    clamp(ad / league.home, 0.55, 1.65),
    0.15, 3.8
  );

  const expectedAway = clamp(
    league.away *
    clamp(aa / league.away, 0.55, 1.65) *
    clamp(hd / league.away, 0.55, 1.65),
    0.15, 3.8
  );

  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  let over15 = 0;
  let over25 = 0;
  let btts = 0;

  let bestScore = "";
  let bestProbability = -1;
  let total = 0;

  const scores = [];

  for (let h = 0; h <= 10; h++) {
    for (let a = 0; a <= 10; a++) {
      const probability =
        poisson(expectedHome, h) *
        poisson(expectedAway, a);

      scores.push({ h, a, probability });
      total += probability;

      if (probability > bestProbability) {
        bestProbability = probability;
        bestScore = h + "-" + a;
      }
    }
  }

  if (total <= 0) {
    return {
      available: false,
      reason: "Prediction calculation could not be completed"
    };
  }

  for (const score of scores) {
    const p = score.probability / total;

    if (score.h > score.a) homeWin += p;
    else if (score.h === score.a) draw += p;
    else awayWin += p;

    if (score.h + score.a >= 2) over15 += p;
    if (score.h + score.a >= 3) over25 += p;
    if (score.h > 0 && score.a > 0) btts += p;
  }

  const percent = value => Math.round(value * 100);

  const outcomes = [
    percent(homeWin),
    percent(draw),
    percent(awayWin)
  ];

  outcomes[outcomes.indexOf(Math.max(...outcomes))] +=
    100 - outcomes.reduce((a, b) => a + b, 0);

  const minimum = Math.min(
    homeStats.played,
    awayStats.played
  );

  const coverage =
    Math.min(4, homeStats.home.played) +
    Math.min(4, awayStats.away.played);

  const competitionSupport = Math.min(
    8, Math.floor(league.matches / 20)
  );

  const confidence = Math.round(
    clamp(35 + minimum * 5 + coverage + competitionSupport, 45, 78)
  );

  return {
    available: true,
    homeWin: outcomes[0],
    draw: outcomes[1],
    awayWin: outcomes[2],
    correctScore: bestScore,
    over15: percent(over15),
    over25: percent(over25),
    btts: percent(btts),
    expectedHomeGoals: Number(expectedHome.toFixed(2)),
    expectedAwayGoals: Number(expectedAway.toFixed(2)),
    homeMatches: homeStats.played,
    awayMatches: awayStats.played,
    confidence,
    confidenceType: "data_support_score",
    homeHistorySource: homeSource,
    awayHistorySource: awaySource,
    leagueHistoryMatches: league.matches,
    analysis:
      "Based on weighted recent form, venue performance and competition scoring averages. The data-support score is not a verified probability of winning."
  };
}

// ------------------------------
// PRIVATE D1 PREDICTION STORAGE
// ------------------------------

// Uses the existing Cloudflare binding:
// env.BOAZ_DB
//
// Original predictions are inserted once.
// The unique fixture_id index prevents duplicates.

async function savePrivatePredictions(db, matches) {
  if (!db) {
    return {
      ok: false,
      attempted: 0,
      error: "BOAZ_DB binding is missing"
    };
  }

  const now = Date.now();

  const eligible = safeArray(matches).filter(match => {
    const kickoff = new Date(match.utcDate).getTime();

    return (
      match.id !== null &&
      match.id !== undefined &&
      ["SCHEDULED", "TIMED"].includes(match.status) &&
      Number.isFinite(kickoff) &&
      kickoff > now &&
      match.prediction?.available === true
    );
  });

  if (!eligible.length) {
    return {
      ok: true,
      attempted: 0
    };
  }

  const statements = eligible.map(match => {
    return db.prepare(`
      INSERT OR IGNORE INTO private_predictions (
        fixture_id,
        home_team,
        away_team,
        competition,
        kickoff_time,
        prediction_json,
        model_version
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      String(match.id),
      match.homeTeam?.name || "Unknown",
      match.awayTeam?.name || "Unknown",
      match.competition?.name ||
        match.competition?.code ||
        "Unknown",
      match.utcDate,
      JSON.stringify(match.prediction),
      MODEL_VERSION
    );
  });

  try {
    // Use small batches to keep database operations manageable.
    for (let i = 0; i < statements.length; i += 50) {
      await db.batch(statements.slice(i, i + 50));
    }

    return {
      ok: true,
      attempted: eligible.length
    };
  } catch (error) {
    console.error("BOAZ prediction storage error:", error);

    return {
      ok: false,
      attempted: eligible.length,
      error: error.message
    };
  }
}

// ------------------------------
// PRIVATE D1 RESULT SETTLEMENT
// ------------------------------

// Actual scores are saved separately.
// Already settled results are never overwritten.

async function settlePrivatePredictionResults(db, finishedMatches) {
  if (!db) {
    return {
      ok: false,
      attempted: 0,
      error: "BOAZ_DB binding is missing"
    };
  }

  const eligible = safeArray(finishedMatches).filter(match => {
    return (
      match.id !== null &&
      match.id !== undefined &&
      match.status === "FINISHED" &&
      Number.isInteger(match.score?.fullTime?.home) &&
      Number.isInteger(match.score?.fullTime?.away)
    );
  });

  if (!eligible.length) {
    return {
      ok: true,
      attempted: 0
    };
  }

  const settledAt = new Date().toISOString();

  const statements = eligible.map(match => {
    return db.prepare(`
      INSERT INTO prediction_results (
        prediction_id,
        actual_home_goals,
        actual_away_goals,
        settlement_status,
        settled_at
      )
      SELECT
        id,
        ?,
        ?,
        'SETTLED',
        ?
      FROM private_predictions
      WHERE fixture_id = ?

      ON CONFLICT(prediction_id) DO UPDATE SET
        actual_home_goals = excluded.actual_home_goals,
        actual_away_goals = excluded.actual_away_goals,
        settlement_status = 'SETTLED',
        settled_at = excluded.settled_at

      WHERE prediction_results.settlement_status = 'PENDING'
    `).bind(
      match.score.fullTime.home,
      match.score.fullTime.away,
      settledAt,
      String(match.id)
    );
  });

  try {
    for (let i = 0; i < statements.length; i += 50) {
      await db.batch(statements.slice(i, i + 50));
    }

    return {
      ok: true,
      attempted: eligible.length
    };
  } catch (error) {
    console.error("BOAZ result settlement error:", error);

    return {
      ok: false,
      attempted: eligible.length,
      error: error.message
    };
  }
}

// ------------------------------
// LIVE MATCH MINUTE
// ------------------------------

function estimateLiveMinute(match) {
  if (Number.isFinite(match.minute)) {
    return { minute: match.minute, estimated: false };
  }

  if (!match.utcDate) {
    return { minute: null, estimated: false };
  }

  const kickoff = new Date(match.utcDate).getTime();

  if (!Number.isFinite(kickoff)) {
    return { minute: null, estimated: false };
  }

  const elapsed = Math.floor((Date.now() - kickoff) / 60000);

  if (elapsed < 0) {
    return { minute: null, estimated: false };
  }

  if (elapsed < 45) {
    return { minute: Math.max(1, elapsed), estimated: true };
  }

  if (elapsed < 60) {
    return { minute: 45, estimated: true };
  }

  return {
    minute: Math.min(90, elapsed - 15),
    estimated: true
  };
}

function getLiveInfo(match) {
  const status = match.status || "UNKNOWN";

  const home = match.score?.fullTime?.home ??
    match.score?.regularTime?.home;

  const away = match.score?.fullTime?.away ??
    match.score?.regularTime?.away;

  const isLive = LIVE_STATUSES.includes(status);

  let minute = null;
  let minuteEstimated = false;

  if (status === "IN_PLAY") {
    const result = estimateLiveMinute(match);
    minute = result.minute;
    minuteEstimated = result.estimated;
  }

  return {
    isLive,
    status,
    minute,
    minuteEstimated,
    minuteLabel:
      status === "PAUSED"
        ? "HT"
        : status === "IN_PLAY" && minute !== null
          ? minute + "'"
          : status === "IN_PLAY"
            ? "LIVE"
            : status,
    homeScore: Number.isFinite(home) ? home : null,
    awayScore: Number.isFinite(away) ? away : null
  };
}

// ------------------------------
// MAIN API
// ------------------------------

async function handleMatches(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }

  if (request.method !== "GET") {
    return json({
      success: false,
      error: "Method not allowed"
    }, 405);
  }

  const token = env.FOOTBALL_API_KEY;

  if (!token) {
    return json({
      success: false,
      error: "FOOTBALL_API_KEY secret is missing"
    }, 500);
  }

  try {
    const today = localDate();
    const url = new URL(request.url);

    const requestedFrom = url.searchParams.get("dateFrom");
    const requestedTo = url.searchParams.get("dateTo");

    const from = isValidDate(requestedFrom)
      ? requestedFrom
      : today;

    const proposedTo = isValidDate(requestedTo)
      ? requestedTo
      : addDays(from, FIXTURE_DAYS);

    const to = proposedTo >= from &&
      proposedTo <= addDays(from, MAX_API_PERIOD_DAYS - 1)
      ? proposedTo
      : addDays(from, FIXTURE_DAYS);

    const origin = url.origin;

    const fixtureResult = await getFixtures(
      token, from, to, origin
    );

    const matches = fixtureResult.matches.sort((a, b) => {
      const al = LIVE_STATUSES.includes(a.status);
      const bl = LIVE_STATUSES.includes(b.status);

      if (al && !bl) return -1;
      if (!al && bl) return 1;

      return new Date(a.utcDate) - new Date(b.utcDate);
    });

    const finishedResult = await getFinishedMatches(
      token, today, origin
    );

    const historyResult = await getHistory(
      token,
      addDays(today, -HISTORY_DAYS),
      addDays(today, -1),
      origin
    );

    const goalToken = env.GOAL_API_KEY || "";

    const goalLiveResult = goalToken
      ? await getGoalLiveFixtures(goalToken, origin)
      : {
          fixtures: [],
          cached: false,
          error: "GOAL_API_KEY secret is missing"
        };

    const history = buildTeamHistory(historyResult.matches);

    let goalEventsRequests = 0;
    let goalMatchedFixtures = 0;
    let goalScorersFound = 0;

    const outputMatches = await Promise.all(
      matches.map(async match => {
        let scorerData = attachGoalScorers(match);

        if (
          LIVE_STATUSES.includes(match.status) &&
          goalToken &&
          goalLiveResult.fixtures.length
        ) {
          const fixture = findMatchingGoalFixture(
            match, goalLiveResult.fixtures
          );

          if (fixture) {
            goalMatchedFixtures++;

            const events = await getGoalFixtureEvents(
              fixture.id, goalToken, origin
            );

            if (!events.cached && !events.error) {
              goalEventsRequests++;
            }

            if (events.events.length) {
              scorerData = {
                ...scorerData,
                goalScorers: events.events,
                goalScorersAvailable: true,
                goalScorersSource: "GOAL API"
              };

              goalScorersFound++;
            }
          }
        }

        const homeId = match.homeTeam.id;
        const awayId = match.awayTeam.id;
        const competitionId = match.competition?.id;

        const homeHistory = getRelevantHistory(
          history, homeId, competitionId
        );

        const awayHistory = getRelevantHistory(
          history, awayId, competitionId
        );

        const homeStats = calculateTeamStats(
          homeHistory.matches, homeId
        );

        const awayStats = calculateTeamStats(
          awayHistory.matches, awayId
        );

        const league = calculateLeagueAverages(
          historyResult.matches, competitionId
        );

        const live = getLiveInfo(match);

        return {
          ...scorerData,
          minute: live.minute,
          minuteEstimated: live.minuteEstimated,
          live,
          prediction: makePrediction(
            homeStats,
            awayStats,
            league,
            homeHistory.source,
            awayHistory.source
          )
        };
      })
    );

    // ------------------------------
    // SAVE ORIGINAL UPCOMING PREDICTIONS
    // ------------------------------

    const database = env.BOAZ_DB;

    const predictionStorage = await savePrivatePredictions(
      database,
      outputMatches
    );

    // ------------------------------
    // SETTLE FINISHED PREDICTIONS
    // ------------------------------

    const resultSettlement = await settlePrivatePredictionResults(
      database,
      finishedResult.matches
    );

    const liveCount = outputMatches.filter(
      match => match.live.isLive
    ).length;

    const upcomingCount = outputMatches.filter(
      match => ["SCHEDULED", "TIMED"].includes(match.status)
    ).length;

    const predictionsAvailable = outputMatches.filter(
      match => match.prediction.available
    ).length;

    const apiRequests =
      fixtureResult.requests +
      finishedResult.requests +
      historyResult.requests;

    return json({
      success: true,

      date: today,
      dateFrom: from,
      dateTo: to,
      timezone: TIME_ZONE,

      count: outputMatches.length,
      liveCount,
      upcomingCount,

      finishedCount: finishedResult.matches.length,
      finishedMatches: finishedResult.matches,

      finishedRetentionHours: FINISHED_RETENTION_HOURS,
      finishedCached: finishedResult.cached,

      historyStandard: MAX_HISTORY_MATCHES,
      historyDays: HISTORY_DAYS,
      minimumHistory: MIN_HISTORY_MATCHES,
      historyMatches: historyResult.matches.length,

      predictionsAvailable,

      apiRequests,

      fixtureCached: fixtureResult.cached,
      historyCached: historyResult.cached,

      // Database operation status only.
      // No private prediction records are exposed.
      database: {
        configured: Boolean(database),
        predictionStorage: predictionStorage.ok,
        predictionAttempts: predictionStorage.attempted,
        resultSettlement: resultSettlement.ok,
        settlementAttempts: resultSettlement.attempted
      },

      goalScorersEnabled: true,

      goalScorersSource:
        "GOAL API with football-data.org fallback",

      goalApi: {
        configured: Boolean(goalToken),
        authenticated: Boolean(
          goalToken && !goalLiveResult.error
        ),
        liveFixturesReceived: goalLiveResult.fixtures.length,
        matchedLiveFixtures: goalMatchedFixtures,
        liveMatchesWithGoalScorers: goalScorersFound,
        cached: goalLiveResult.cached,
        error: goalLiveResult.error
      },

      goalScorersNote:
        "GOAL API events are used when matching live fixtures and events are available. Otherwise football-data.org scorer data is used when available.",

      model: {
        name: "BOAZ Weighted Poisson Model",
        version: MODEL_VERSION,
        confidenceMeaning:
          "Indicative data-support score, not a verified probability of winning"
      },

      competitions: [
        ...new Set(
          outputMatches
            .map(match => match.competition?.code)
            .filter(Boolean)
        )
      ],

      matches: outputMatches
    });

  } catch (error) {
    console.error("BOAZ Worker error:", error);

    return json({
      success: false,
      error: error.message
    }, 502);
  }
}

// ------------------------------
// CLOUDFLARE ENTRY POINT
// ------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/matches") {
      return handleMatches(request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "BOAZ FOOTBALL is running.",
      { headers: corsHeaders }
    );
  }
};
