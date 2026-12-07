
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Serve website assets.
    if (url.pathname !== "/api/matches") {
      if (env.ASSETS) return env.ASSETS.fetch(request);

      return new Response("BOAZ FOOTBALL is running.", {
        status: 200
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders()
      });
    }

    if (request.method !== "GET") {
      return json({ success: false, error: "Method not allowed" }, 405);
    }

    if (!env.FOOTBALL_API_KEY) {
      return json({
        success: false,
        error: "FOOTBALL_API_KEY is missing."
      }, 500);
    }

    try {
      function ugandaDate(date = new Date()) {
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Kampala",
          year: "numeric",
          month: "2-digit",
          day: "2-digit"
        }).formatToParts(date);

        const values = {};
        for (const p of parts) values[p.type] = p.value;

        return `${values.year}-${values.month}-${values.day}`;
      }

      function shiftDate(date, days) {
        const d = new Date(`${date}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
      }

      const today = ugandaDate();
      const tomorrow = shiftDate(today, 1);
      const historyStart = shiftDate(today, -180);

      // Limit API requests to protect the free API allowance.
      // One request is reserved for fixtures.
      let networkRequests = 0;
      const maxRequests = 9;

      // API helper with Cloudflare history caching.
      async function apiFetch(path, cacheSeconds = 0) {
        let cache = null;
        let cacheKey = null;

        if (
          cacheSeconds > 0 &&
          typeof caches !== "undefined" &&
          caches.default
        ) {
          cache = caches.default;

          cacheKey = new Request(
            new URL(
              "/__boaz_cache/" + encodeURIComponent(path),
              url.origin
            ).toString()
          );

          try {
            const cached = await cache.match(cacheKey);

            if (cached) {
              return await cached.json();
            }
          } catch (error) {
            // Continue with the live API if cache is unavailable.
          }
        }

        if (networkRequests >= maxRequests) {
          throw new Error(
            "API request limit reached. Remaining teams will be checked on the next refresh."
          );
        }

        networkRequests++;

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

        const body = await response.text();

        if (!response.ok) {
          throw new Error(
            `Football API error ${response.status}: ${body.slice(0, 200)}`
          );
        }

        const data = JSON.parse(body);

        if (cache && cacheKey) {
          try {
            await cache.put(
              cacheKey,
              new Response(body, {
                headers: {
                  "Content-Type": "application/json",
                  "Cache-Control": `public, max-age=${cacheSeconds}`
                }
              })
            );
          } catch (error) {
            // Live results remain usable if caching fails.
          }
        }

        return data;
      }

      // 1. Retrieve fixtures.
      const fixtureData = await apiFetch(
        `/matches?dateFrom=${today}&dateTo=${tomorrow}&limit=500`
      );

      const fixtures = Array.isArray(fixtureData.matches)
        ? fixtureData.matches
        : [];

      // Only upcoming scheduled fixtures.
      const upcoming = fixtures
        .filter(match => {
          if (!match.utcDate) return false;

          const kickoff = new Date(match.utcDate);

          if (Number.isNaN(kickoff.getTime())) return false;

          const date = ugandaDate(kickoff);

          return (
            (date === today || date === tomorrow) &&
            ["SCHEDULED", "TIMED"].includes(match.status)
          );
        })
        .sort(
          (a, b) =>
            new Date(a.utcDate) - new Date(b.utcDate)
        );

      // 2. Collect all teams in upcoming fixtures.
      const teams = new Map();

      for (const match of upcoming) {
        if (match.homeTeam?.id) {
          teams.set(match.homeTeam.id, match.homeTeam);
        }

        if (match.awayTeam?.id) {
          teams.set(match.awayTeam.id, match.awayTeam);
        }
      }

      // 3. Retrieve each team's own recent completed matches.
      const teamHistory = new Map();
      const historyErrors = [];

      for (const [teamId, team] of teams) {
        try {
          const result = await apiFetch(
            `/teams/${teamId}/matches?dateFrom=${historyStart}&dateTo=${today}&status=FINISHED&limit=20`,
            1800
          );

          const validMatches = Array.isArray(result.matches)
            ? result.matches.filter(match => {
                const hg = match.score?.fullTime?.home;
                const ag = match.score?.fullTime?.away;

                return (
                  match.status === "FINISHED" &&
                  Number.isFinite(hg) &&
                  Number.isFinite(ag)
                );
              })
            : [];

          teamHistory.set(teamId, validMatches);

        } catch (error) {
          teamHistory.set(teamId, []);

          historyErrors.push({
            team: team.name,
            teamId,
            error: error.message
          });
        }
      }

      // 4. Calculate recent team statistics.
      function teamStats(teamId, beforeDate) {
        const results = teamHistory.get(teamId) || [];

        const recent = results
          .filter(match => {
            const date = new Date(match.utcDate);

            return (
              !Number.isNaN(date.getTime()) &&
              date < beforeDate
            );
          })
          .sort(
            (a, b) =>
              new Date(b.utcDate) - new Date(a.utcDate)
          )
          .slice(0, 5);

        let gf = 0;
        let ga = 0;
        let homePlayed = 0;
        let awayPlayed = 0;

        for (const match of recent) {
          const hg = match.score.fullTime.home;
          const ag = match.score.fullTime.away;

          if (match.homeTeam?.id === teamId) {
            gf += hg;
            ga += ag;
            homePlayed++;
          } else if (match.awayTeam?.id === teamId) {
            gf += ag;
            ga += hg;
            awayPlayed++;
          }
        }

        const played = recent.length;

        return {
          played,
          gf: played ? gf / played : 0,
          ga: played ? ga / played : 0,
          homePlayed,
          awayPlayed
        };
      }

      // 5. Poisson calculations.
      function factorial(n) {
        let result = 1;

        for (let i = 2; i <= n; i++) {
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

      // 6. Generate predictions.
      function analyse(match) {
        const kickoff = new Date(match.utcDate);
        const homeId = match.homeTeam?.id;
        const awayId = match.awayTeam?.id;

        if (!homeId || !awayId) {
          return {
            available: false,
            reason: "Missing team information."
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

        // Expected goals.
        let homeGoals =
          1.45 *
          (home.gf / 1.30) *
          (away.ga / 1.30);

        let awayGoals =
          1.15 *
          (away.gf / 1.30) *
          (home.ga / 1.30);

        homeGoals = Math.max(
          0.2,
          Math.min(3.5, homeGoals)
        );

        awayGoals = Math.max(
          0.2,
          Math.min(3.5, awayGoals)
        );

        let homeWin = 0;
        let draw = 0;
        let awayWin = 0;
        let over15 = 0;
        let over25 = 0;
        let btts = 0;
        let total = 0;

        let bestScore = "";
        let bestProbability = -1;

        for (let h = 0; h <= 8; h++) {
          for (let a = 0; a <= 8; a++) {
            const probability =
              poisson(h, homeGoals) *
              poisson(a, awayGoals);

            total += probability;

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
          Math.round((value / total) * 100);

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

          homeMatches: home.played,
          awayMatches: away.played,

          confidence:
            home.played >= 5 && away.played >= 5
              ? "Medium"
              : "Low"
        };
      }

      // 7. Attach predictions to fixtures.
      const matches = upcoming.map(match => ({
        ...match,
        prediction: analyse(match)
      }));

      const predictionsAvailable = matches.filter(
        match => match.prediction.available
      ).length;

      const historyMatches = new Set(
        [...teamHistory.values()]
          .flat()
          .map(match => match.id)
      ).size;

      // 8. Return diagnostic information and predictions.
      return json({
        success: true,
        date: today,
        tomorrow,
        timezone: "Africa/Kampala",

        count: matches.length,
        predictionsAvailable,
        predictionsUnavailable: matches.length - predictionsAvailable,

        teamsRequested: teams.size,
        teamsWithHistory: [...teamHistory.values()]
          .filter(matches => matches.length > 0).length,

        historyMatches,
        historyStart,

        apiRequests,

        historyErrors,

        matches,

        source: "football-data.org",

        disclaimer:
          "Predictions are statistical estimates, not guaranteed results."
      });

    } catch (error) {
      return json({
        success: false,
        error: error.message ||
          "Unable to retrieve football information."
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
