
const API_BASE = "https://api.football-data.org/v4";
const TIME_ZONE = "Africa/Kampala";
const CACHE = caches.default;

const MAX_HISTORY_MATCHES = 5;
const HISTORY_DAYS = 90;
const MIN_HISTORY_MATCHES = 3;
const MAX_HISTORY_API_CALLS = 8;
const CACHE_SECONDS = 21600;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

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
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function apiFetch(path, token) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      "X-Auth-Token": token,
      "Accept": "application/json"
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      `Football API error ${response.status}: ${
        data.message || response.statusText
      }`
    );
  }

  return data;
}

// Retrieve the five most recent completed matches.
// Cached histories reduce API calls.

async function getTeamHistory(
  teamId,
  token,
  dateFrom,
  dateTo,
  budget
) {
  const cacheKey = new Request(
    `https://boaz-football-cache.example/team-${teamId}`
  );

  const cached = await CACHE.match(cacheKey);

  if (cached) {
    return {
      ...(await cached.json()),
      cached: true,
      deferred: false
    };
  }

  if (budget.calls >= MAX_HISTORY_API_CALLS) {
    return {
      matches: [],
      cached: false,
      deferred: true
    };
  }

  budget.calls++;

  const params = new URLSearchParams({
    dateFrom,
    dateTo,
    status: "FINISHED",
    limit: "20"
  });

  const data = await apiFetch(
    `/teams/${teamId}/matches?${params.toString()}`,
    token
  );

  const matches = (data.matches || [])
    .filter(match =>
      match.status === "FINISHED" &&
      match.score?.fullTime &&
      Number.isFinite(match.score.fullTime.home) &&
      Number.isFinite(match.score.fullTime.away)
    )
    .sort((a, b) =>
      new Date(b.utcDate) - new Date(a.utcDate)
    )
    .slice(0, MAX_HISTORY_MATCHES);

  const result = { matches };

  await CACHE.put(
    cacheKey,
    new Response(JSON.stringify(result), {
      headers: {
        "Cache-Control": `public, max-age=${CACHE_SECONDS}`
      }
    })
  );

  return {
    ...result,
    cached: false,
    deferred: false
  };
}

// Analyse overall, home and away form separately.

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
    const homeId = match.homeTeam?.id;
    const awayId = match.awayTeam?.id;

    const homeGoals = match.score?.fullTime?.home;
    const awayGoals = match.score?.fullTime?.away;

    if (
      !Number.isFinite(homeGoals) ||
      !Number.isFinite(awayGoals)
    ) continue;

    if (homeId === teamId) {
      overall.scored.push(homeGoals);
      overall.conceded.push(awayGoals);

      home.scored.push(homeGoals);
      home.conceded.push(awayGoals);

    } else if (awayId === teamId) {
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

function poisson(lambda, goals) {
  let probability = Math.exp(-lambda);

  for (let i = 1; i <= goals; i++) {
    probability *= lambda / i;
  }

  return probability;
}

// Generate statistical match predictions.

function makePrediction(homeStats, awayStats) {
  if (
    homeStats.played < MIN_HISTORY_MATCHES ||
    awayStats.played < MIN_HISTORY_MATCHES
  ) {
    return {
      available: false,
      reason: "Insufficient recent match data",
      homeMatches: homeStats.played,
      awayMatches: awayStats.played
    };
  }

  // Use venue-specific form when at least two
  // relevant matches are available.
  // Otherwise use overall recent form.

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

      scores.push({ h, a, probability });
      totalProbability += probability;

      if (probability > bestProbability) {
        bestProbability = probability;
        bestScore = `${h}-${a}`;
      }
    }
  }

  // Normalise probabilities to account for
  // the small probability outside the score range.

  for (const score of scores) {
    const probability =
      score.probability / totalProbability;

    if (score.h > score.a) homeWin += probability;
    else if (score.h === score.a) draw += probability;
    else awayWin += probability;

    if (score.h + score.a >= 2) over15 += probability;
    if (score.h + score.a >= 3) over25 += probability;

    if (score.h > 0 && score.a > 0) {
      btts += probability;
    }
  }

  const percent = value =>
    Math.round(value * 100);

  const confidence = Math.min(
    80,
    40 + Math.min(homeStats.played, awayStats.played) * 8
  );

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

    confidence,

    analysis: "Last 5 completed matches, maximum 90 days, with venue-specific form where available."
  };
}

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
    const tomorrow = addDays(today, 1);

    const fixtureParams = new URLSearchParams({
      dateFrom: today,
      dateTo: tomorrow
    });

    const fixtureData = await apiFetch(
      `/matches?${fixtureParams.toString()}`,
      token
    );

    // Exclude live and completed matches.

    const matches = (fixtureData.matches || [])
      .filter(match =>
        ["SCHEDULED", "TIMED"].includes(match.status) &&
        match.homeTeam?.id &&
        match.awayTeam?.id
      )
      .sort((a, b) =>
        new Date(a.utcDate) - new Date(b.utcDate)
      );

    const dateFrom = addDays(today, -HISTORY_DAYS);
    const dateTo = today;

    const teamIds = [
      ...new Set(
        matches.flatMap(match => [
          match.homeTeam.id,
          match.awayTeam.id
        ])
      )
    ];

    const history = {};
    const historyErrors = [];
    const deferredTeams = [];

    const budget = { calls: 0 };

    // Check every team's cache first.
    // Fetch no more than eight new team histories.

    for (const teamId of teamIds) {
      try {
        const result = await getTeamHistory(
          teamId,
          token,
          dateFrom,
          dateTo,
          budget
        );

        history[teamId] = result.matches;

        if (result.deferred) {
          deferredTeams.push(teamId);
        }

      } catch (error) {
        historyErrors.push({
          teamId,
          error: error.message
        });

        history[teamId] = [];
      }
    }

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

        prediction: makePrediction(
          homeStats,
          awayStats
        )
      };
    });

    return json({
      success: true,

      date: today,
      timezone: TIME_ZONE,

      count: outputMatches.length,

      historyStandard: MAX_HISTORY_MATCHES,
      historyDays: HISTORY_DAYS,
      minimumHistory: MIN_HISTORY_MATCHES,

      historyMatches: Object.values(history).reduce(
        (total, list) => total + list.length,
        0
      ),

      predictionsAvailable: outputMatches.filter(
        match => match.prediction.available
      ).length,

      historyApiCalls: budget.calls,
      apiRequests: 1 + budget.calls,

      deferredTeams,
      historyErrors,

      matches: outputMatches
    });

  } catch (error) {
    return json({
      success: false,
      error: error.message
    }, 502);
  }
}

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
