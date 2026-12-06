
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Allow normal website files to load.
    if (url.pathname !== "/api/matches") {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response("BOAZ FOOTBALL is running.", {
        status: 200
      });
    }

    // Handle browser CORS checks.
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders()
      });
    }

    if (request.method !== "GET") {
      return json({
        error: "Method not allowed"
      }, 405);
    }

    // Check that the football API secret exists.
    if (!env.FOOTBALL_API_KEY) {
      return json({
        error: "Football API key is missing. Add FOOTBALL_API_KEY in Cloudflare."
      }, 500);
    }

    try {
      // Uganda uses East Africa Time (UTC+3).
      function ugandaDate(date = new Date()) {
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Kampala",
          year: "numeric",
          month: "2-digit",
          day: "2-digit"
        }).formatToParts(date);

        const values = {};
        for (const part of parts) {
          values[part.type] = part.value;
        }

        return `${values.year}-${values.month}-${values.day}`;
      }

      function shiftDate(dateString, days) {
        const date = new Date(`${dateString}T12:00:00Z`);
        date.setUTCDate(date.getUTCDate() + days);
        return date.toISOString().slice(0, 10);
      }

      const today = ugandaDate();
      const tomorrow = shiftDate(today, 1);
      const historyStart = shiftDate(today, -120);
      const yesterday = shiftDate(today, -1);

      // Request football-data.org.
      async function apiFetch(path) {
        const response = await fetch(
          `https://api.football-data.org/v4${path}`,
          {
            method: "GET",
            headers: {
              "X-Auth-Token": env.FOOTBALL_API_KEY,
              "Accept": "application/json"
            }
          }
        );

        if (!response.ok) {
          const message = await response.text();

          throw new Error(
            `Football API error (${response.status}): ${message.slice(0, 300)}`
          );
        }

        return response.json();
      }

      // Get today's and tomorrow's fixtures.
      const fixtureData = await apiFetch(
        `/matches?dateFrom=${today}&dateTo=${tomorrow}&limit=500`
      );

      const fixtures = Array.isArray(fixtureData.matches)
        ? fixtureData.matches
        : [];

      // Find the competitions represented in the fixtures.
      const competitionCodes = [
        ...new Set(
          fixtures
            .map(match => match.competition?.code)
            .filter(Boolean)
        )
      ];

      // Get recent completed matches for those competitions.
      let history = [];

      if (competitionCodes.length > 0) {
        const competitionQuery = encodeURIComponent(
          competitionCodes.join(",")
        );

        const historyData = await apiFetch(
          `/matches?dateFrom=${historyStart}&dateTo=${yesterday}&status=FINISHED&competitions=${competitionQuery}&limit=500`
        );

        history = Array.isArray(historyData.matches)
          ? historyData.matches
          : [];
      }

      // Get the last five completed matches for a team
      // before the fixture being analysed.
      function teamStats(teamId, beforeDate) {
        const matches = history
          .filter(match => {
            if (match.status !== "FINISHED") return false;

            const kickoff = new Date(match.utcDate);
            if (Number.isNaN(kickoff.getTime())) return false;

            if (kickoff >= beforeDate) return false;

            return (
              match.homeTeam?.id === teamId ||
              match.awayTeam?.id === teamId
            );
          })
          .sort(
            (a, b) =>
              new Date(b.utcDate) - new Date(a.utcDate)
          )
          .slice(0, 5);

        let goalsFor = 0;
        let goalsAgainst = 0;

        for (const match of matches) {
          const homeGoals = match.score?.fullTime?.home;
          const awayGoals = match.score?.fullTime?.away;

          if (
            !Number.isFinite(homeGoals) ||
            !Number.isFinite(awayGoals)
          ) {
            continue;
          }

          if (match.homeTeam.id === teamId) {
            goalsFor += homeGoals;
            goalsAgainst += awayGoals;
          } else {
            goalsFor += awayGoals;
            goalsAgainst += homeGoals;
          }
        }

        const count = matches.length;

        return {
          played: count,
          gf: count ? goalsFor / count : 0,
          ga: count ? goalsAgainst / count : 0
        };
      }

      // Calculate Poisson probability.
      function factorial(number) {
        let result = 1;

        for (let i = 2; i <= number; i++) {
          result *= i;
        }

        return result;
      }

      function poisson(goals, expected) {
        return (
          Math.exp(-expected) *
          Math.pow(expected, goals) /
          factorial(goals)
        );
      }

      function analyse(match) {
        const kickoff = new Date(match.utcDate);

        const homeId = match.homeTeam?.id;
        const awayId = match.awayTeam?.id;

        if (!homeId || !awayId || Number.isNaN(kickoff.getTime())) {
          return {
            available: false,
            reason: "Missing team or fixture information."
          };
        }

        const home = teamStats(homeId, kickoff);
        const away = teamStats(awayId, kickoff);

        if (home.played < 3 || away.played < 3) {
          return {
            available: false,
            reason: "Insufficient recent match data.",
            homeMatches: home.played,
            awayMatches: away.played
          };
        }

        // Team-specific expected goals estimate.
        let homeGoals =
          1.45 *
          (home.gf / 1.30) *
          (away.ga / 1.30);

        let awayGoals =
          1.15 *
          (away.gf / 1.30) *
          (home.ga / 1.30);

        homeGoals = Math.max(0.2, Math.min(3.5, homeGoals));
        awayGoals = Math.max(0.2, Math.min(3.5, awayGoals));

        let homeWin = 0;
        let draw = 0;
        let awayWin = 0;
        let over15 = 0;
        let over25 = 0;
        let btts = 0;

        let bestScore = "";
        let bestProbability = -1;

        for (let h = 0; h <= 8; h++) {
          for (let a = 0; a <= 8; a++) {
            const probability =
              poisson(h, homeGoals) *
              poisson(a, awayGoals);

            if (h > a) homeWin += probability;
            else if (h === a) draw += probability;
            else awayWin += probability;

            if (h + a > 1) over15 += probability;
            if (h + a > 2) over25 += probability;
            if (h > 0 && a > 0) btts += probability;

            if (probability > bestProbability) {
              bestProbability = probability;
              bestScore = `${h}-${a}`;
            }
          }
        }

        const percent = value =>
          Math.round(value * 100);

        return {
          available: true,
          homeWin: percent(homeWin),
          draw: percent(draw),
          awayWin: percent(awayWin),
          over15: percent(over15),
          over25: percent(over25),
          btts: percent(btts),
          correctScore: bestScore,
          expectedHomeGoals: Number(homeGoals.toFixed(2)),
          expectedAwayGoals: Number(awayGoals.toFixed(2)),
          homeMatches: home.played,
          awayMatches: away.played,
          confidence:
            home.played >= 5 && away.played >= 5
              ? "Medium"
              : "Low"
        };
      }

      // Keep only upcoming fixtures today and tomorrow in Uganda.
      const matches = fixtures
        .filter(match => {
          if (!match.utcDate) return false;

          const kickoff = new Date(match.utcDate);

          if (Number.isNaN(kickoff.getTime())) return false;

          const matchDate = ugandaDate(kickoff);

          return (
            (matchDate === today || matchDate === tomorrow) &&
            ["SCHEDULED", "TIMED"].includes(match.status)
          );
        })
        .sort(
          (a, b) =>
            new Date(a.utcDate) - new Date(b.utcDate)
        )
        .map(match => ({
          ...match,
          prediction: analyse(match)
        }));

      return json({
        success: true,
        date: today,
        tomorrow,
        timezone: "Africa/Kampala",
        count: matches.length,
        historyMatches: history.length,
        matches,
        source: "football-data.org",
        disclaimer:
          "Predictions are statistical estimates, not guaranteed results."
      });

    } catch (error) {
      return json({
        success: false,
        error: error.message || "Unable to retrieve football matches."
      }, 502);
    }
  }
};

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders()
  });
}
