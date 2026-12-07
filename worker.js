
const API_BASE = "https://api.football-data.org/v4";
const TIME_ZONE = "Africa/Kampala";
const CACHE = caches.default;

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

async function getTeamHistory(teamId, token, dateFrom, dateTo) {
  const cacheUrl = new URL(
    `https://boaz-football-cache.example/team-${teamId}-${dateFrom}-${dateTo}`
  );

  const cacheKey = new Request(cacheUrl.toString());
  const cached = await CACHE.match(cacheKey);

  if (cached) {
    return cached.json();
  }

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
      match.score &&
      match.score.fullTime &&
      Number.isFinite(match.score.fullTime.home) &&
      Number.isFinite(match.score.fullTime.away)
    )
    .sort((a, b) =>
      new Date(b.utcDate) - new Date(a.utcDate)
    )
    .slice(0, 5);

  const result = { matches };

  await CACHE.put(
    cacheKey,
    new Response(JSON.stringify(result), {
      headers: { "Cache-Control": "public, max-age=1800" }
    })
  );

  return result;
}

function calculateTeamStats(matches, teamId) {
  const scored = [];
  const conceded = [];

  for (const match of matches) {
    const homeId = match.homeTeam?.id;
    const awayId = match.awayTeam?.id;
    const homeGoals = match.score.fullTime.home;
    const awayGoals = match.score.fullTime.away;

    if (homeId === teamId) {
      scored.push(homeGoals);
      conceded.push(awayGoals);
    } else if (awayId === teamId) {
      scored.push(awayGoals);
      conceded.push(homeGoals);
    }
  }

  return {
    played: scored.length,
    scored: average(scored),
    conceded: average(conceded)
  };
}

function poisson(lambda, goals) {
  let probability = Math.exp(-lambda);

  for (let i = 1; i <= goals; i++) {
    probability *= lambda / i;
  }

  return probability;
}

function makePrediction(homeStats, awayStats) {
  if (homeStats.played < 3 || awayStats.played < 3) {
    return {
      available: false,
      reason: "Insufficient recent match data"
    };
  }

  const homeGoals = Math.max(
    0.15,
    (homeStats.scored + awayStats.conceded) / 2 * 1.10
  );

  const awayGoals = Math.max(
    0.15,
    (awayStats.scored + homeStats.conceded) / 2 * 0.90
  );

  const scores = [];
  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  let over15 = 0;
  let over25 = 0;
  let btts = 0;
  let bestScore = "";
  let bestProbability = -1;

  for (let h = 0; h <= 5; h++) {
    for (let a = 0; a <= 5; a++) {
      const probability =
        poisson(homeGoals, h) * poisson(awayGoals, a);

      scores.push({ h, a, probability });

      if (h > a) homeWin += probability;
      else if (h === a) draw += probability;
      else awayWin += probability;

      if (h + a >= 2) over15 += probability;
      if (h + a >= 3) over25 += probability;
      if (h > 0 && a > 0) btts += probability;

      if (probability > bestProbability) {
        bestProbability = probability;
        bestScore = `${h}-${a}`;
      }
    }
  }

  const percent = value =>
    Math.round(value * 100);

  const confidence = Math.round(
    Math.min(90, 45 + Math.min(homeStats.played, awayStats.played) * 5)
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
    expectedHomeGoals: Number(homeGoals.toFixed(2)),
    expectedAwayGoals: Number(awayGoals.toFixed(2)),
    homeMatches: homeStats.played,
    awayMatches: awayStats.played,
    confidence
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
    return json({ success: false, error: "Method not allowed" }, 405);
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

    const matches = (fixtureData.matches || [])
      .filter(match =>
        ["SCHEDULED", "TIMED"].includes(match.status) &&
        match.homeTeam?.id &&
        match.awayTeam?.id
      )
      .sort((a, b) =>
        new Date(a.utcDate) - new Date(b.utcDate)
      );

    const dateFrom = addDays(today, -180);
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

    // Limit to eight teams per request to protect the API request limit.
    const teamsToFetch = teamIds.slice(0, 8);
    let networkRequests = 1;

    await Promise.all(
      teamsToFetch.map(async teamId => {
        try {
          const result = await getTeamHistory(
            teamId,
            token,
            dateFrom,
            dateTo
          );

          history[teamId] = result.matches;
        } catch (error) {
          historyErrors.push({
            teamId,
            error: error.message
          });
          history[teamId] = [];
        }
      })
    );

    // Count actual API calls is not available from cached responses.
    networkRequests += teamsToFetch.length;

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
        prediction: makePrediction(homeStats, awayStats)
      };
    });

    return json({
      success: true,
      date: today,
      timezone: TIME_ZONE,
      count: outputMatches.length,
      historyMatches: Object.values(history).reduce(
        (total, list) => total + list.length,
        0
      ),
      predictionsAvailable: outputMatches.filter(
        match => match.prediction.available
      ).length,
      historyErrors,
      apiRequests: networkRequests,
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

    return new Response("BOAZ FOOTBALL is running.", {
      headers: corsHeaders
    });
  }
};
