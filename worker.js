
const API_BASE = "https://api.football-data.org/v4";
const GOAL_API_BASE = "https://api.goal-api.com/v1";
const TIME_ZONE = "Africa/Kampala";
const CACHE = caches.default;

const MAX_HISTORY_MATCHES = 5;
const HISTORY_DAYS = 90;
const MIN_HISTORY_MATCHES = 3;

const HISTORY_CACHE_SECONDS = 21600;
const FIXTURE_CACHE_SECONDS = 60;
const FINISHED_CACHE_SECONDS = 60;
const FINISHED_RETENTION_HOURS = 48;
const GOAL_LIVE_CACHE_SECONDS = 10;
const GOAL_EVENTS_CACHE_SECONDS = 15;

const FIXTURE_DAYS = 7;
const MAX_API_PERIOD_DAYS = 10;

const INCLUDED_STATUSES = [
  "SCHEDULED", "TIMED", "IN_PLAY",
  "PAUSED", "SUSPENDED", "POSTPONED"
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
// FOOTBALL-DATA.ORG API
// ------------------------------

async function apiFetch(path, token, includeGoals = false) {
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

// ------------------------------
// GOAL API AUTHENTICATION
// ------------------------------

async function goalApiFetch(path, token) {
  if (!token) {
    throw new Error("GOAL_API_KEY secret is missing");
  }

  const response = await fetch(GOAL_API_BASE + path, {
    method: "GET",
    headers: {
      "Authorization": "Bearer " + token,
      "Accept": "application/json"
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      "GOAL API HTTP " +
      response.status +
      ": " +
      (data.message || response.statusText)
    );
  }

  if (data.success === false) {
    throw new Error(
      data.message || "GOAL API reported an unsuccessful request"
    );
  }

  return data;
}

// ------------------------------
// GOAL API RESPONSE HELPERS
// ------------------------------

function unwrapGoalData(response) {
  return response?.data ?? response;
}

function findArray(data, possibleKeys) {
  if (Array.isArray(data)) return data;

  if (!data || typeof data !== "object") {
    return [];
  }

  for (const key of possibleKeys) {
    if (Array.isArray(data[key])) {
      return data[key];
    }
  }

  if (data.data) {
    return findArray(data.data, possibleKeys);
  }

  return [];
}

function getGoalFixturesArray(response) {
  const data = unwrapGoalData(response);

  return findArray(data, [
    "fixtures",
    "matches",
    "results",
    "items"
  ]);
}

function getGoalEventsArray(response) {
  const data = unwrapGoalData(response);

  return findArray(data, [
    "events",
    "goals",
    "items",
    "results"
  ]);
}

// ------------------------------
// GOAL API TEAM AND FIXTURE HELPERS
// ------------------------------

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

  if (!team || typeof team !== "object") {
    return "";
  }

  return (
    team.name ||
    team.teamName ||
    team.team_name ||
    team.displayName ||
    team.shortName ||
    ""
  );
}

function readFixtureTeams(fixture) {
  const home =
    fixture.homeTeam ||
    fixture.home_team ||
    fixture.home ||
    fixture.teams?.home ||
    {};

  const away =
    fixture.awayTeam ||
    fixture.away_team ||
    fixture.away ||
    fixture.teams?.away ||
    {};

  return {
    home: readTeamName(home),
    away: readTeamName(away)
  };
}

function readFixtureKickoff(fixture) {
  return (
    fixture.kickoffUtc ||
    fixture.kickoff_utc ||
    fixture.utcDate ||
    fixture.startTime ||
    fixture.start_time ||
    fixture.date ||
    null
  );
}

function readGoalFixtureId(fixture) {
  return (
    fixture.id ??
    fixture.fixtureId ??
    fixture.fixture_id ??
    fixture.internalId ??
    fixture.internal_id ??
    null
  );
}

function findMatchingGoalFixture(match, goalFixtures) {
  const homeName = normalizeTeamName(match.homeTeam?.name);
  const awayName = normalizeTeamName(match.awayTeam?.name);

  if (!homeName || !awayName) return null;

  const footballKickoff = new Date(match.utcDate).getTime();

  for (const fixture of goalFixtures) {
    const teams = readFixtureTeams(fixture);

    const goalHome = normalizeTeamName(teams.home);
    const goalAway = normalizeTeamName(teams.away);

    if (
      !goalHome ||
      !goalAway ||
      homeName !== goalHome ||
      awayName !== goalAway
    ) {
      continue;
    }

    const goalKickoff = new Date(
      readFixtureKickoff(fixture)
    ).getTime();

    // Do not match unrelated fixtures with the same teams.
    if (
      Number.isFinite(footballKickoff) &&
      Number.isFinite(goalKickoff) &&
      Math.abs(footballKickoff - goalKickoff) >
        6 * 60 * 60 * 1000
    ) {
      continue;
    }

    const id = readGoalFixtureId(fixture);

    if (id !== null) {
      return {
        id: String(id),
        fixture
      };
    }
  }

  return null;
}

// ------------------------------
// GOAL API EVENT PARSING
// ------------------------------

function readPersonName(person) {
  if (typeof person === "string") return person;

  if (!person || typeof person !== "object") {
    return null;
  }

  return (
    person.name ||
    person.playerName ||
    person.player_name ||
    person.fullName ||
    person.full_name ||
    null
  );
}

function readEventMinute(event) {
  const value =
    event.minute ??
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

function readEventInjuryTime(event) {
  const value =
    event.injuryTime ??
    event.injury_time ??
    event.extraTime ??
    event.extra_time ??
    event.time?.extra ??
    null;

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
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

    const scorerObject =
      event.scorer ||
      event.player ||
      event.goalScorer ||
      event.goal_scorer ||
      event.playerScored ||
      null;

    const scorer = readPersonName(scorerObject);

    const isGoal =
      type.includes("goal") ||
      type.includes("penalty") ||
      type.includes("own") ||
      Boolean(scorer);

    if (!isGoal || !scorer) continue;

    const minute = readEventMinute(event);
    const injuryTime = readEventInjuryTime(event);

    let minuteLabel = "";

    if (minute !== null) {
      minuteLabel = String(minute);

      if (injuryTime !== null && injuryTime > 0) {
        minuteLabel += "+" + injuryTime;
      }

      minuteLabel += "'";
    }

    const team =
      event.team ||
      event.teamName ||
      event.team_name ||
      null;

    const assist =
      event.assist ||
      event.assistPlayer ||
      event.assist_player ||
      null;

    result.push({
      scorer,
      scorerId:
        scorerObject && typeof scorerObject === "object"
          ? scorerObject.id ?? null
          : null,

      team: readTeamName(team) || null,
      teamId:
        team && typeof team === "object"
          ? team.id ?? null
          : null,

      minute,
      injuryTime,
      minuteLabel,

      assist: readPersonName(assist),
      assistId:
        assist && typeof assist === "object"
          ? assist.id ?? null
          : null,

      type: event.type || event.detail || "GOAL",
      penalty: type.includes("penalty"),
      ownGoal: type.includes("own"),

      source: "GOAL API"
    });
  }

  return result;
}

// ------------------------------
// GOAL API LIVE FIXTURES CACHE
// ------------------------------

function makeCacheKey(origin, type, dateFrom, dateTo) {
  const url = new URL(
    "/__boaz_cache/" +
    type + "/" +
    dateFrom + "/" +
    dateTo,
    origin
  );

  return url.toString();
}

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
    // Cache failures must not stop the API.
  }
}

async function getGoalLiveFixtures(token, origin) {
  const cacheKey = makeCacheKey(
    origin,
    "goal-live-fixtures-v1",
    "live",
    "live"
  );

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.fixtures)) {
    return {
      fixtures: cached.fixtures,
      cached: true,
      error: null
    };
  }

  try {
    const response = await goalApiFetch(
      "/fixtures/live",
      token
    );

    const fixtures = getGoalFixturesArray(response);

    await writeCache(
      cacheKey,
      { fixtures },
      GOAL_LIVE_CACHE_SECONDS
    );

    return {
      fixtures,
      cached: false,
      error: null
    };

  } catch (error) {
    return {
      fixtures: [],
      cached: false,
      error: error.message
    };
  }
}

// ------------------------------
// GOAL API MATCH EVENTS
// ------------------------------

async function getGoalFixtureEvents(
  fixtureId,
  token,
  origin
) {
  const cacheKey = makeCacheKey(
    origin,
    "goal-events-" + fixtureId,
    "live",
    "live"
  );

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.events)) {
    return {
      events: cached.events,
      cached: true,
      error: null
    };
  }

  try {
    const response = await goalApiFetch(
      "/fixtures/" +
      encodeURIComponent(fixtureId) +
      "/events",
      token
    );

    const events = parseGoalEvents(
      getGoalEventsArray(response)
    );

    await writeCache(
      cacheKey,
      { events },
      GOAL_EVENTS_CACHE_SECONDS
    );

    return {
      events,
      cached: false,
      error: null
    };

  } catch (error) {
    return {
      events: [],
      cached: false,
      error: error.message
    };
  }
}

// ------------------------------
// GOAL SCORERS: FOOTBALL-DATA FALLBACK
// ------------------------------

function getGoalScorers(match) {
  const goals = safeArray(match.goals);

  return goals
    .filter(goal =>
      goal.scorer ||
      goal.assist ||
      goal.minute != null
    )
    .map(goal => {
      const minute = goal.minute;
      const injuryTime = goal.injuryTime;

      let minuteLabel = "";

      if (Number.isFinite(minute)) {
        minuteLabel = String(minute);

        if (
          Number.isFinite(injuryTime) &&
          injuryTime > 0
        ) {
          minuteLabel += "+" + injuryTime;
        }

        minuteLabel += "'";
      }

      return {
        scorer: goal.scorer?.name || "Unknown scorer",
        scorerId: goal.scorer?.id ?? null,
        team: goal.team?.name || null,
        teamId: goal.team?.id ?? null,
        minute,
        injuryTime,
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
    goalScorersSource:
      scorers.length > 0
        ? "football-data.org"
        : "Not available"
  };
}

// ------------------------------
// FIXTURES
// ------------------------------

async function getFixtures(
  token,
  dateFrom,
  dateTo,
  origin
) {
  const cacheKey = makeCacheKey(
    origin,
    "fixtures-goals-v1",
    dateFrom,
    dateTo
  );

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.matches)) {
    return {
      matches: cached.matches,
      cached: true,
      requests: 0
    };
  }

  const allMatches = new Map();
  let requests = 0;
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
      token,
      true
    );

    requests++;

    for (const match of data.matches || []) {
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
    cached: false,
    requests
  };
}

// ------------------------------
// FINISHED MATCHES - 48 HOURS
// ------------------------------

async function getFinishedMatches(
  token,
  today,
  origin
) {
  const dateFrom = addDays(today, -2);
  const dateTo = today;

  const cacheKey = makeCacheKey(
    origin,
    "finished-goals-v1",
    dateFrom,
    dateTo
  );

  const cached = await readCache(cacheKey);

  let matches;
  let wasCached = false;
  let requests = 0;

  if (cached && Array.isArray(cached.matches)) {
    matches = cached.matches;
    wasCached = true;
  } else {
    const params = new URLSearchParams({
      dateFrom,
      dateTo,
      status: "FINISHED"
    });

    const data = await apiFetch(
      "/matches?" + params.toString(),
      token,
      true
    );

    requests++;

    matches = data.matches || [];

    await writeCache(
      cacheKey,
      { matches },
      FINISHED_CACHE_SECONDS
    );
  }

  const now = Date.now();

  const retentionMs =
    FINISHED_RETENTION_HOURS * 60 * 60 * 1000;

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
        now - kickoff < retentionMs &&
        Number.isFinite(match.score?.fullTime?.home) &&
        Number.isFinite(match.score?.fullTime?.away)
      );
    })
    .map(attachGoalScorers);

  filtered.sort(
    (a, b) =>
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

async function getHistory(
  token,
  dateFrom,
  dateTo,
  origin
) {
  const cacheKey = makeCacheKey(
    origin,
    "history",
    dateFrom,
    dateTo
  );

  const cached = await readCache(cacheKey);

  if (cached && Array.isArray(cached.matches)) {
    return {
      matches: cached.matches,
      cached: true,
      requests: 0
    };
  }

  const allMatches = new Map();
  let requests = 0;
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
    cached: false,
    requests
  };
}

// ------------------------------
// TEAM HISTORY
// ------------------------------

function buildTeamHistory(matches) {
  const history = {};

  for (const match of matches) {
    const homeId = String(match.homeTeam.id);
    const awayId = String(match.awayTeam.id);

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

function getRelevantHistory(
  history,
  teamId,
  competitionId
) {
  const allMatches = history[String(teamId)] || [];

  const sameCompetition = allMatches.filter(
    match =>
      String(match.competition?.id) ===
      String(competitionId)
  );

  if (sameCompetition.length >= MIN_HISTORY_MATCHES) {
    return {
      matches: sameCompetition,
      source: "same competition"
    };
  }

  return {
    matches: allMatches,
    source: "recent team matches"
  };
}

// ------------------------------
// LEAGUE AVERAGES
// ------------------------------

function calculateLeagueAverages(matches, competitionId) {
  let selected = matches.filter(
    match =>
      String(match.competition?.id) ===
      String(competitionId)
  );

  if (selected.length < 20) {
    selected = matches;
  }

  const homeGoals = [];
  const awayGoals = [];

  for (const match of selected) {
    const home = match.score.fullTime.home;
    const away = match.score.fullTime.away;

    if (
      Number.isFinite(home) &&
      Number.isFinite(away)
    ) {
      homeGoals.push(home);
      awayGoals.push(away);
    }
  }

  return {
    home: Math.max(0.7, average(homeGoals)),
    away: Math.max(0.7, average(awayGoals)),
    matches: homeGoals.length
  };
}

// ------------------------------
// TEAM STATISTICS
// ------------------------------

function calculateTeamStats(matches, teamId) {
  const overallScored = [];
  const overallConceded = [];

  const homeScored = [];
  const homeConceded = [];

  const awayScored = [];
  const awayConceded = [];

  for (const match of matches) {
    const homeGoals = match.score.fullTime.home;
    const awayGoals = match.score.fullTime.away;

    if (
      !Number.isFinite(homeGoals) ||
      !Number.isFinite(awayGoals)
    ) {
      continue;
    }

    if (String(match.homeTeam.id) === String(teamId)) {
      overallScored.push(homeGoals);
      overallConceded.push(awayGoals);

      homeScored.push(homeGoals);
      homeConceded.push(awayGoals);

    } else if (
      String(match.awayTeam.id) === String(teamId)
    ) {
      overallScored.push(awayGoals);
      overallConceded.push(homeGoals);

      awayScored.push(awayGoals);
      awayConceded.push(homeGoals);
    }
  }

  return {
    played: overallScored.length,
    scored: weightedAverage(overallScored),
    conceded: weightedAverage(overallConceded),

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

function venueAverage(venueValue, overallValue, played) {
  if (!played) return overallValue;

  const venueWeight = played / (played + 3);

  return (
    venueValue * venueWeight +
    overallValue * (1 - venueWeight)
  );
}

// ------------------------------
// POISSON MODEL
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
  homeHistorySource,
  awayHistorySource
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

  const homeAttack = venueAverage(
    homeStats.home.scored,
    homeStats.scored,
    homeStats.home.played
  );

  const homeDefence = venueAverage(
    homeStats.home.conceded,
    homeStats.conceded,
    homeStats.home.played
  );

  const awayAttack = venueAverage(
    awayStats.away.scored,
    awayStats.scored,
    awayStats.away.played
  );

  const awayDefence = venueAverage(
    awayStats.away.conceded,
    awayStats.conceded,
    awayStats.away.played
  );

  const homeAttackStrength = clamp(
    homeAttack / league.home,
    0.55,
    1.65
  );

  const homeDefenceStrength = clamp(
    homeDefence / league.away,
    0.55,
    1.65
  );

  const awayAttackStrength = clamp(
    awayAttack / league.away,
    0.55,
    1.65
  );

  const awayDefenceStrength = clamp(
    awayDefence / league.home,
    0.55,
    1.65
  );

  const expectedHomeGoals = clamp(
    league.home *
    homeAttackStrength *
    awayDefenceStrength,
    0.15,
    3.8
  );

  const expectedAwayGoals = clamp(
    league.away *
    awayAttackStrength *
    homeDefenceStrength,
    0.15,
    3.8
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

  for (let h = 0; h <= 10; h++) {
    for (let a = 0; a <= 10; a++) {
      const probability =
        poisson(expectedHomeGoals, h) *
        poisson(expectedAwayGoals, a);

      scores.push({ h, a, probability });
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

    if (score.h + score.a >= 2) over15 += probability;
    if (score.h + score.a >= 3) over25 += probability;
    if (score.h > 0 && score.a > 0) btts += probability;
  }

  const percent = value => Math.round(value * 100);

  const outcomes = [
    percent(homeWin),
    percent(draw),
    percent(awayWin)
  ];

  const difference = 100 -
    outcomes.reduce((sum, value) => sum + value, 0);

  const largestIndex = outcomes.indexOf(
    Math.max(...outcomes)
  );

  outcomes[largestIndex] += difference;

  const minimumMatches = Math.min(
    homeStats.played,
    awayStats.played
  );

  const venueCoverage =
    Math.min(4, homeStats.home.played) +
    Math.min(4, awayStats.away.played);

  const competitionSupport = Math.min(
    8,
    Math.floor(league.matches / 20)
  );

  const confidence = Math.round(
    clamp(
      35 +
      minimumMatches * 5 +
      venueCoverage +
      competitionSupport,
      45,
      78
    )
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

    expectedHomeGoals: Number(
      expectedHomeGoals.toFixed(2)
    ),

    expectedAwayGoals: Number(
      expectedAwayGoals.toFixed(2)
    ),

    homeMatches: homeStats.played,
    awayMatches: awayStats.played,
    confidence,
    confidenceType: "data_support_score",
    homeHistorySource,
    awayHistorySource,
    leagueHistoryMatches: league.matches,

    analysis:
      "Based on weighted recent form, venue performance and competition scoring averages. The data-support score is not a verified probability of winning."
  };
}

// ------------------------------
// LIVE MATCH MINUTE
// ------------------------------

function estimateLiveMinute(match) {
  if (Number.isFinite(match.minute)) {
    return {
      minute: match.minute,
      estimated: false
    };
  }

  if (!match.utcDate) {
    return { minute: null, estimated: false };
  }

  const kickoff = new Date(match.utcDate).getTime();

  if (!Number.isFinite(kickoff)) {
    return { minute: null, estimated: false };
  }

  const elapsed = Math.floor(
    (Date.now() - kickoff) / 60000
  );

  if (elapsed < 0) {
    return { minute: null, estimated: false };
  }

  if (elapsed < 45) {
    return {
      minute: Math.max(1, elapsed),
      estimated: true
    };
  }

  if (elapsed < 60) {
    return { minute: 45, estimated: true };
  }

  return {
    minute: Math.min(90, elapsed - 15),
    estimated: true
  };
}

// ------------------------------
// LIVE MATCH INFORMATION
// ------------------------------

function getLiveInfo(match) {
  const status = match.status || "UNKNOWN";

  const homeScore =
    match.score?.fullTime?.home ??
    match.score?.regularTime?.home;

  const awayScore =
    match.score?.fullTime?.away ??
    match.score?.regularTime?.away;

  const isLive = LIVE_STATUSES.includes(status);

  let minute = null;
  let minuteEstimated = false;

  if (status === "IN_PLAY") {
    const result = estimateLiveMinute(match);
    minute = result.minute;
    minuteEstimated = result.estimated;
  }

  if (status === "PAUSED") {
    minute = null;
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

    homeScore: Number.isFinite(homeScore)
      ? homeScore
      : null,

    awayScore: Number.isFinite(awayScore)
      ? awayScore
      : null
  };
}

// ------------------------------
// MAIN API HANDLER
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

    const maximumDateTo = addDays(
      dateFrom,
      MAX_API_PERIOD_DAYS - 1
    );

    const dateTo =
      proposedTo >= dateFrom &&
      proposedTo <= maximumDateTo
        ? proposedTo
        : addDays(dateFrom, FIXTURE_DAYS);

    const origin = url.origin;

    // Existing football-data.org fixtures.
    const fixtureResult = await getFixtures(
      token,
      dateFrom,
      dateTo,
      origin
    );

    const matches = fixtureResult.matches.sort((a, b) => {
      const aLive = LIVE_STATUSES.includes(a.status);
      const bLive = LIVE_STATUSES.includes(b.status);

      if (aLive && !bLive) return -1;
      if (!aLive && bLive) return 1;

      return new Date(a.utcDate) - new Date(b.utcDate);
    });

    // Existing finished-match feed.
    const finishedResult = await getFinishedMatches(
      token,
      today,
      origin
    );

    // Existing historical data.
    const historyFrom = addDays(today, -HISTORY_DAYS);
    const historyTo = addDays(today, -1);

    const historyResult = await getHistory(
      token,
      historyFrom,
      historyTo,
      origin
    );

    // Retrieve GOAL API live fixtures independently.
    const goalToken = env.GOAL_API_KEY || "";

    let goalLiveResult = {
      fixtures: [],
      cached: false,
      error: goalToken
        ? null
        : "GOAL_API_KEY secret is missing"
    };

    if (goalToken) {
      goalLiveResult = await getGoalLiveFixtures(
        goalToken,
        origin
      );
    }

    const history = buildTeamHistory(
      historyResult.matches
    );

    let goalEventsRequests = 0;
    let goalMatchedFixtures = 0;
    let goalScorersFound = 0;

    // Attach GOAL API events to live matches only.
    const outputMatches = await Promise.all(
      matches.map(async match => {
        let scorerData = attachGoalScorers(match);

        if (
          LIVE_STATUSES.includes(match.status) &&
          goalToken &&
          goalLiveResult.fixtures.length > 0
        ) {
          const goalFixture = findMatchingGoalFixture(
            match,
            goalLiveResult.fixtures
          );

          if (goalFixture) {
            goalMatchedFixtures++;

            const eventResult = await getGoalFixtureEvents(
              goalFixture.id,
              goalToken,
              origin
            );

            if (!eventResult.cached) {
              goalEventsRequests++;
            }

            if (eventResult.events.length > 0) {
              scorerData = {
                ...scorerData,
                goalScorers: eventResult.events,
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

        const homeRelevant = getRelevantHistory(
          history,
          homeId,
          competitionId
        );

        const awayRelevant = getRelevantHistory(
          history,
          awayId,
          competitionId
        );

        const homeStats = calculateTeamStats(
          homeRelevant.matches,
          homeId
        );

        const awayStats = calculateTeamStats(
          awayRelevant.matches,
          awayId
        );

        const league = calculateLeagueAverages(
          historyResult.matches,
          competitionId
        );

        const liveInfo = getLiveInfo(match);

        return {
          ...scorerData,

          minute: liveInfo.minute,
          minuteEstimated: liveInfo.minuteEstimated,
          live: liveInfo,

          prediction: makePrediction(
            homeStats,
            awayStats,
            league,
            homeRelevant.source,
            awayRelevant.source
          )
        };
      })
    );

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
      fixtureResult.requests +
      finishedResult.requests +
      historyResult.requests +
      goalEventsRequests +
      (goalToken && !goalLiveResult.cached &&
       !goalLiveResult.error ? 1 : 0);

    return json({
      success: true,

      date: today,
      dateFrom,
      dateTo,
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

      predictionsAvailable: availablePredictions,

      apiRequests,

      fixtureCached: fixtureResult.cached,
      historyCached: historyResult.cached,

      goalScorersEnabled: true,
      goalScorersSource: "GOAL API with football-data.org fallback",

      goalApi: {
        configured: Boolean(goalToken),
        authenticated: Boolean(
          goalToken &&
          !goalLiveResult.error
        ),
        liveFixturesReceived:
          goalLiveResult.fixtures.length,
        matchedLiveFixtures: goalMatchedFixtures,
        liveMatchesWithGoalScorers: goalScorersFound,
        cached: goalLiveResult.cached,
        error: goalLiveResult.error
      },

      goalScorersNote:
        "GOAL API events are used when a matching live fixture and goal events are available. Otherwise football-data.org scorer data is used when available.",

      model: {
        name: "BOAZ Weighted Poisson Model",
        version: "2.0",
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
    return json({
      success: false,
      error: error.message
    }, 502);
  }
}

// ------------------------------
// CLOUDFLARE WORKER ENTRY POINT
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
      {
        headers: corsHeaders
      }
    );
  }
};
