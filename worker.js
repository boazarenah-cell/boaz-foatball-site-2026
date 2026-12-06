
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // API endpoint
    if (url.pathname === "/api/matches") {

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders()
        });
      }

      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      if (!env.FOOTBALL_API_KEY) {
        return json({
          error: "Football API key is missing"
        }, 500);
      }

      try {
        // Uganda date
        function ugandaDate(date = new Date()) {
          const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Africa/Kampala",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
          }).formatToParts(date);

          const values = {};
          parts.forEach(p => values[p.type] = p.value);

          return `${values.year}-${values.month}-${values.day}`;
        }

        const today = ugandaDate();

        function shiftDate(date, days) {
          const d = new Date(date + "T12:00:00Z");
          d.setUTCDate(d.getUTCDate() + days);
          return d.toISOString().slice(0, 10);
        }

        // Football-data.org API request
        async function apiFetch(path) {
          const response = await fetch(
            "https://api.football-data.org/v4" + path,
            {
              headers: {
                "X-Auth-Token": env.FOOTBALL_API_KEY
              }
            }
          );

          const body = await response.text();

          if (!response.ok) {
            throw new Error(
              "Football API error " +
              response.status + ": " +
              body.slice(0, 300)
            );
          }

          try {
            return JSON.parse(body);
          } catch {
            throw new Error("Football API returned invalid JSON");
          }
        }

        // Get today's fixtures
        const todayData = await apiFetch(
          "/matches?dateFrom=" + today +
          "&dateTo=" + shiftDate(today, 1) +
          "&limit=500"
        );

        const todayFixtures = todayData.matches || [];

        // Use today's competition codes to find relevant history
        const competitionCodes = [
          ...new Set(
            todayFixtures
              .map(m => m.competition?.code)
              .filter(Boolean)
          )
        ];

        // Get 120 days of completed matches.
        // dateTo is exclusive, so today includes yesterday's results.
        const historyParams = new URLSearchParams({
          dateFrom: shiftDate(today, -120),
          dateTo: today,
          status: "FINISHED",
          limit: "500"
        });

        if (competitionCodes.length > 0) {
          historyParams.set(
            "competitions",
            competitionCodes.join(",")
          );
        }

        const historyData = await apiFetch(
          "/matches?" + historyParams.toString()
        );

        const history = (historyData.matches || []).filter(m =>
          m.status === "FINISHED" &&
          typeof m.score?.fullTime?.home === "number" &&
          typeof m.score?.fullTime?.away === "number"
        );

        // Find each team's recent completed matches
        function teamStats(teamId, beforeDate) {
          const games = history
            .filter(m =>
              m.utcDate < beforeDate &&
              (
                m.homeTeam?.id === teamId ||
                m.awayTeam?.id === teamId
              )
            )
            .sort((a, b) =>
              new Date(b.utcDate) - new Date(a.utcDate)
            )
            .slice(0, 5);

          let gf = 0;
          let ga = 0;

          games.forEach(m => {
            const isHome = m.homeTeam.id === teamId;

            gf += isHome
              ? m.score.fullTime.home
              : m.score.fullTime.away;

            ga += isHome
              ? m.score.fullTime.away
              : m.score.fullTime.home;
          });

          return {
            played: games.length,
            gf: games.length ? gf / games.length : 0,
            ga: games.length ? ga / games.length : 0
          };
        }

        // Poisson probability calculation
        function poisson(lambda, goals) {
          let probability = Math.exp(-lambda);

          for (let i = 1; i <= goals; i++) {
            probability *= lambda / i;
          }

          return probability;
        }

        // Analyse a fixture
        function analyse(match) {
          const homeId = match.homeTeam?.id;
          const awayId = match.awayTeam?.id;

          if (!homeId || !awayId) {
            return {
              available: false,
              reason: "Team information unavailable"
            };
          }

          const home = teamStats(homeId, match.utcDate);
          const away = teamStats(awayId, match.utcDate);

          if (home.played < 3 || away.played < 3) {
            return {
              available: false,
              reason:
                "Insufficient recent match data: " +
                (match.homeTeam?.name || "Home team") +
                " " + home.played + "/3, " +
                (match.awayTeam?.name || "Away team") +
                " " + away.played + "/3 recent matches"
            };
          }

          // Expected goals
          const base = 1.30;

          const homeGoals = Math.max(0.2, Math.min(
            3.5,
            1.45 * (home.gf / base) * (away.ga / base)
          ));

          const awayGoals = Math.max(0.2, Math.min(
            3.5,
            1.15 * (away.gf / base) * (home.ga / base)
          ));

          const homeProbabilities = [];
          const awayProbabilities = [];

          for (let i = 0; i <= 8; i++) {
            homeProbabilities[i] = poisson(homeGoals, i);
            awayProbabilities[i] = poisson(awayGoals, i);
          }

          let homeWin = 0;
          let draw = 0;
          let awayWin = 0;
          let over15 = 0;
          let over25 = 0;
          let btts = 0;
          let total = 0;

          let best = {
            probability: -1,
            home: 0,
            away: 0
          };

          for (let x = 0; x <= 8; x++) {
            for (let y = 0; y <= 8; y++) {
              const p =
                homeProbabilities[x] *
                awayProbabilities[y];

              total += p;

              if (x > y) homeWin += p;
              else if (x === y) draw += p;
              else awayWin += p;

              if (x + y >= 2) over15 += p;
              if (x + y >= 3) over25 += p;
              if (x > 0 && y > 0) btts += p;

              if (p > best.probability) {
                best = {
                  probability: p,
                  home: x,
                  away: y
                };
              }
            }
          }

          const percent = n =>
            Math.round((n / total) * 100);

          return {
            available: true,

            homeWin: percent(homeWin),
            draw: percent(draw),
            awayWin: percent(awayWin),

            over15: percent(over15),
            over25: percent(over25),
            btts: percent(btts),

            correctScore:
              best.home + "-" + best.away,

            expectedHomeGoals:
              Number(homeGoals.toFixed(2)),

            expectedAwayGoals:
              Number(awayGoals.toFixed(2)),

            sampleSize: {
              home: home.played,
              away: away.played
            },

            confidence:
              Math.min(home.played, away.played) >= 5
                ? "Medium"
                : "Low"
          };
        }

        // Only today's upcoming fixtures in Uganda time
        const matches = todayFixtures
          .filter(match => {
            if (!match.utcDate) return false;

            const kickoff = new Date(match.utcDate);

            return !isNaN(kickoff.getTime()) &&
              ugandaDate(kickoff) === today &&
              ["SCHEDULED", "TIMED"].includes(match.status);
          })
          .sort((a, b) =>
            new Date(a.utcDate) - new Date(b.utcDate)
          )
          .map(match => ({
            ...match,
            prediction: analyse(match)
          }));

        // API response
        return json({
          date: today,
          timezone: "Africa/Kampala",
          count: matches.length,

          historySummary: {
            requestedDays: 120,
            completedMatchesReturned: history.length,
            competitionsChecked: competitionCodes
          },

          matches,

          source: "football-data.org",

          disclaimer:
            "Predictions are statistical estimates, not guarantees."
        });

      } catch (error) {
        return json({
          error: error.message
        }, 502);
      }
    }

    // Serve website files through Cloudflare Assets
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", {
      status: 404
    });
  }
};

// CORS headers
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  };
}

// JSON response helper
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}
