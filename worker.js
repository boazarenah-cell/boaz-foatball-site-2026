
const API_BASE = "https://api.football-data.org/v4";
const TIME_ZONE = "Africa/Kampala";
const CACHE = caches.default;

const MAX_HISTORY_MATCHES = 5;
const HISTORY_DAYS = 90;
const MIN_HISTORY_MATCHES = 3;

const HISTORY_CACHE_SECONDS = 21600;
const FIXTURE_CACHE_SECONDS = 60;
const FIXTURE_DAYS = 7;
const MAX_API_PERIOD_DAYS = 10;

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

// JSON response
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

// Date helpers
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

function average(values) {
  if (!values.length) return 0;

  return values.reduce((a, b) => a + b, 0) /
    values.length;
}

// Football API request
async function apiFetch(path, token) {
  const response = await fetch(API_BASE + path, {
    method: "GET",
    headers: {
      "X-Auth-Token": token,
      "Accept": "application/json"
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      "Football API error " +
      response.status +
      ": " +
      (data.message || response.statusText)
    );
  }

  return data;
}

// Cache helpers
async function readCache(key) {
  try {
    const cached = await CACHE.match(new Request(key));

    if (!cached) return null;

    return await cached.json();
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
    // Continue if cache storage fails.
  }
}

// Fixtures
async function getFixtures(token, dateFrom, dateTo) {
  const cacheKey =
    "https://boaz-football-cache.example/fixtures/" +
    dateFrom + "/" + dateTo;

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.matches)) {
    return {
      matches: cached.matches,
      cached: true
    };
  }

  const allMatches = new Map();

  let currentFrom = dateFrom;

  while (currentFrom <= dateTo) {
    const currentTo = [
      dateTo,
      addDays(currentFrom, MAX_API_PERIOD_DAYS - 1)
    ].sort()[0];

    const params = new URLSearchParams({
      dateFrom: currentFrom,
      dateTo: currentTo
    });

    const data = await apiFetch(
      "/matches?" + params.toString(),
      token
    );

    for (const match of (data.matches || [])) {
      if (
        INCLUDED_STATUSES.includes(match.status) &&
        match.homeTeam?.id &&
        match.awayTeam?.id
      ) {
        allMatches.set(match.id, match);
      }
    }

    currentFrom = addDays(currentTo, 1);
  }

  const matches = Array.from(allMatches.values());

  await writeCache(
    cacheKey,
    { matches },
    FIXTURE_CACHE_SECONDS
  );

  return {
    matches,
    cached: false
  };
}

// Historical matches: retrieve 90 days in safe batches
async function getHistory(token, dateFrom, dateTo) {
  const cacheKey =
    "https://boaz-football-cache.example/history/" +
    dateFrom + "/" + dateTo;

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.matches)) {
    return {
      matches: cached.matches,
      cached: true
    };
  }

  const allMatches = new Map();

  let currentFrom = dateFrom;

  while (currentFrom <= dateTo) {
    const currentTo = [
      dateTo,
      addDays(currentFrom, MAX_API_PERIOD_DAYS - 1)
    ].sort()[0];

    const params = new URLSearchParams({
      dateFrom: currentFrom,
      dateTo: currentTo,
      status: "FINISHED"
    });

    const data = await apiFetch(
      "/matches?" + params.toString(),
      token
    );

    for (const match of (data.matches || [])) {
      if (
        match.id &&
        match.status === "FINISHED" &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        Number.isFinite(match.score?.fullTime?.home) &&
        Number.isFinite(match.score?.fullTime?.away)
      ) {
        allMatches.set(match.id, match);
      }
    }

    currentFrom = addDays(currentTo, 1);
  }

  const matches = Array.from(allMatches.values());

  await writeCache(
    cacheKey,
    { matches },
    HISTORY_CACHE_SECONDS
  );

  return {
    matches,
    cached: false
  };
}

// Build recent history for each team
function buildTeamHistory(matches) {
  const history = {};

  for (const match of matches) {
    const homeId = match.homeTeam.id;
    const awayId = match.awayTeam.id;

    if (!history[homeId]) history[homeId] = [];
    if (!history[awayId]) history[awayId] = [];

    history[homeId].push(match);
    history[awayId].push(match);
  }

  for (const teamId of Object.keys(history)) {
    history[teamId].sort(
      (a, b) => new Date(b.utcDate) - new Date(a.utcDate)
    );

    history[teamId] = history[teamId].slice(
      0,
      MAX_HISTORY_MATCHES
    );
  }

  return history;
}

// Team statistics
function calculateTeamStats(matches, teamId) {
  const overall = {
    scored: [],
    conceded: []
  };

  const home = {
    scored: [],
    conceded: []
  };

  const away = {
    scored: [],
    conceded: []
  };

  for (const match of matches) {
    const homeGoals = match.score.fullTime.home;
    const awayGoals = match.score.fullTime.away;

    if (match.homeTeam.id === teamId) {
      overall.scored.push(homeGoals);
      overall.conceded.push(awayGoals);

      home.scored.push(homeGoals);
      home.conceded.push(awayGoals);

    } else if (match.awayTeam.id === teamId) {
      overall.scored.push(awayGoals);
      overall.conceded.push(homeGoals);

      away.scored.push(awayGoals);
      away.conceded.push(homeGoals);
    }
  }

  return {
    played: overall.scored.length,

    scored: average(overall.scored),
    conceded: average(overall.conceded),

    home: {
      played: home.scored.length,
      scored: average(home.scored),
      conceded: average(home.conceded)
    },

    away: {
      played: away.scored.length,
      scored: average(away.scored),
      conceded: average(away.conceded)
    }
  };
}

// Poisson probability
function poisson(lambda, goals) {
  let probability = Math.exp(-lambda);

  for (let i = 1; i <= goals; i++) {
    probability *= lambda / i;
  }

  return probability;
}

// Prediction model
function makePrediction(homeStats, awayStats) {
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

  const homeAttack =
    homeStats.home.played >= 2
      ? homeStats.home.scored
      : homeStats.scored;

  const homeDefence =
    homeStats.home.played >= 2
      ? homeStats.home.conceded
      : homeStats.conceded;

  const awayAttack =
    awayStats.away.played >= 2
      ? awayStats.away.scored
      : awayStats.scored;

  const awayDefence =
    awayStats.away.played >= 2
      ? awayStats.away.conceded
      : awayStats.conceded;

  const expectedHomeGoals = Math.max(
    0.15,
    ((homeAttack + awayDefence) / 2) * 1.10
  );

  const expectedAwayGoals = Math.max(
    0.15,
    ((awayAttack + homeDefence) / 2) * 0.90
  );

  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  let over15 = 0;
  let over25 = 0;
  let btts = 0;

  let bestScore = "";
  let bestProbability = -1;
  let totalProbability = 0;

  const scores = [];

  for (let h = 0; h <= 7; h++) {
    for (let a = 0; a <= 7; a++) {
      const probability =
        poisson(expectedHomeGoals, h) *
        poisson(expectedAwayGoals, a);

      scores.push({
        h,
        a,
        probability
      });

      totalProbability += probability;

      if (probability > bestProbability) {
        bestProbability = probability;
        bestScore = h + "-" + a;
      }
    }
  }

  if (totalProbability <= 0) {
    return {
      available: false,
      reason: "Prediction calculation could not be completed",
      homeMatches: homeStats.played,
      awayMatches: awayStats.played
    };
  }

  for (const score of scores) {
    const probability =
      score.probability / totalProbability;

    if (score.h > score.a) {
      homeWin += probability;
    } else if (score.h === score.a) {
      draw += probability;
    } else {
      awayWin += probability;
    }

    if (score.h + score.a >= 2) {
      over15 += probability;
    }

    if (score.h + score.a >= 3) {
      over25 += probability;
    }

    if (score.h > 0 && score.a > 0) {
      btts += probability;
    }
  }

  const percent = value => Math.round(value * 100);

  return {
    available: true,

    homeWin: percent(homeWin),
    draw: percent(draw),
    awayWin: percent(awayWin),

    correctScore: bestScore,

    over15: percent(over15),
    over25: percent(over25),
    btts: percent(btts),

    expectedHomeGoals: Number(
      expectedHomeGoals.toFixed(2)
    ),

    expectedAwayGoals: Number(
      expectedAwayGoals.toFixed(2)
    ),

    homeMatches: homeStats.played,
    awayMatches: awayStats.played,

    confidence: Math.min(
      80,
      40 + Math.min(
        homeStats.played,
        awayStats.played
      ) * 8
    ),

    analysis:
      "Based on recent completed matches and available venue-specific form."
  };
}

// Live match information
function getLiveInfo(match) {
  const status = match.status || "UNKNOWN";

  const homeScore =
    match.score?.fullTime?.home ??
    match.score?.regularTime?.home;

  const awayScore =
    match.score?.fullTime?.away ??
    match.score?.regularTime?.away;

  return {
    isLive: LIVE_STATUSES.includes(status),

    status,

    minute: Number.isFinite(match.minute)
      ? match.minute
      : null,

    homeScore: Number.isFinite(homeScore)
      ? homeScore
      : null,

    awayScore: Number.isFinite(awayScore)
      ? awayScore
      : null
  };
}

// Main API handler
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

    const requestedFrom =
      url.searchParams.get("dateFrom");

    const requestedTo =
      url.searchParams.get("dateTo");

    const dateFrom = isValidDate(requestedFrom)
      ? requestedFrom
      : today;

    const proposedTo = isValidDate(requestedTo)
      ? requestedTo
      : addDays(dateFrom, FIXTURE_DAYS);

    // Never allow a fixture period longer than 10 days.
    const maximumDateTo = addDays(
      dateFrom,
      MAX_API_PERIOD_DAYS - 1
    );

    const dateTo =
      proposedTo >= dateFrom &&
      proposedTo <= maximumDateTo
        ? proposedTo
        : addDays(dateFrom, FIXTURE_DAYS);

    const fixtureResult = await getFixtures(
      token,
      dateFrom,
      dateTo
    );

    const matches = fixtureResult.matches.sort((a, b) => {
      const aLive = LIVE_STATUSES.includes(a.status);
      const bLive = LIVE_STATUSES.includes(b.status);

      if (aLive && !bLive) return -1;
      if (!aLive && bLive) return 1;

      return new Date(a.utcDate) - new Date(b.utcDate);
    });

    // Retrieve 90 days of completed history.
    // getHistory divides the request into safe 10-day batches.
    const historyFrom = addDays(
      today,
      -HISTORY_DAYS
    );

    const historyTo = addDays(today, -1);

    const historyResult = await getHistory(
      token,
      historyFrom,
      historyTo
    );

    const history = buildTeamHistory(
      historyResult.matches
    );

    const outputMatches = matches.map(match => {
      const homeId = match.homeTeam.id;
      const awayId = match.awayTeam.id;

      const homeStats = calculateTeamStats(
        history[homeId] || [],
        homeId
      );

      const awayStats = calculateTeamStats(
        history[awayId] || [],
        awayId
      );

      return {
        ...match,

        live: getLiveInfo(match),

        prediction: makePrediction(
          homeStats,
          awayStats
        )
      };
    });

    const liveCount = outputMatches.filter(
      match => match.live.isLive
    ).length;

    const upcomingCount = outputMatches.filter(
      match =>
        ["SCHEDULED", "TIMED"].includes(match.status)
    ).length;

    const availablePredictions = outputMatches.filter(
      match => match.prediction.available
    ).length;

    const apiRequests =
      (fixtureResult.cached ? 0 : 1) +
      (historyResult.cached ? 0 : Math.ceil(
        HISTORY_DAYS / MAX_API_PERIOD_DAYS
      ));

    return json({
      success: true,

      date: today,
      dateFrom,
      dateTo,

      timezone: TIME_ZONE,

      count: outputMatches.length,
      liveCount,
      upcomingCount,

      historyStandard: MAX_HISTORY_MATCHES,
      historyDays: HISTORY_DAYS,
      minimumHistory: MIN_HISTORY_MATCHES,

      historyMatches: historyResult.matches.length,

      predictionsAvailable: availablePredictions,

      apiRequests,

      fixtureCached: fixtureResult.cached,
      historyCached: historyResult.cached,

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
    return json({
      success: false,
      error: error.message
    }, 502);
  }
}

// Cloudflare Worker entry point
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
      {
        headers: corsHeaders
      }
    );
  }
};
