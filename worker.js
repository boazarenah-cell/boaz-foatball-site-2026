
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/matches") {
      if (!env.FOOTBALL_API_KEY) {
        return json({ error: "Football API key is missing" }, 500);
      }

      try {
        const today = new Date(
          Date.now() + 3 * 60 * 60 * 1000
        ).toISOString().slice(0, 10);

        const shiftDate = (date, days) => {
          const d = new Date(date + "T12:00:00Z");
          d.setUTCDate(d.getUTCDate() + days);
          return d.toISOString().slice(0, 10);
        };

        const apiFetch = async (path) => {
          const response = await fetch(
            "https://api.football-data.org/v4" + path,
            {
              headers: {
                "X-Auth-Token": env.FOOTBALL_API_KEY
              },
              cf: {
                cacheTtl: 300,
                cacheEverything: true
              }
            }
          );

          if (!response.ok) {
            throw new Error("Football API error: " + response.status);
          }

          return response.json();
        };

        // Today's fixtures
        const todayData = await apiFetch(
          "/matches?date=" + today
        );

        // Recent completed matches for team statistics
        const historyData = await apiFetch(
          "/matches?dateFrom=" +
          shiftDate(today, -60) +
          "&dateTo=" +
          shiftDate(today, -1) +
          "&limit=500"
        );

        const history = (historyData.matches || []).filter(m =>
          m.status === "FINISHED" &&
          m.score?.fullTime?.home !== null &&
          m.score?.fullTime?.away !== null
        );

        function teamStats(teamId, beforeDate) {
          const games = history
            .filter(m =>
              m.utcDate < beforeDate &&
              (m.homeTeam.id === teamId ||
               m.awayTeam.id === teamId)
            )
            .sort((a, b) =>
              new Date(b.utcDate) - new Date(a.utcDate)
            )
            .slice(0, 5);

          let gf = 0;
          let ga = 0;

          games.forEach(m => {
            const home = m.homeTeam.id === teamId;

            gf += home
              ? m.score.fullTime.home
              : m.score.fullTime.away;

            ga += home
              ? m.score.fullTime.away
              : m.score.fullTime.home;
          });

          if (games.length < 3) return null;

          return {
            played: games.length,
            gf: gf / games.length,
            ga: ga / games.length
          };
        }

        function poisson(lambda, goals) {
          let p = Math.exp(-lambda);

          for (let i = 1; i <= goals; i++) {
            p *= lambda / i;
          }

          return p;
        }

        function analyse(match) {
          const homeId = match.homeTeam?.id;
          const awayId = match.awayTeam?.id;

          if (!homeId || !awayId) return null;

          const home = teamStats(homeId, match.utcDate);
          const away = teamStats(awayId, match.utcDate);

          if (!home || !away) {
            return {
              available: false,
              reason: "Insufficient recent match data"
            };
          }

          const base = 1.30;

          const homeGoals = Math.max(0.2, Math.min(
            3.5,
            1.45 * (home.gf / base) * (away.ga / base)
          ));

          const awayGoals = Math.max(0.2, Math.min(
            3.5,
            1.15 * (away.gf / base) * (home.ga / base)
          ));

          const hp = [];
          const ap = [];

          for (let i = 0; i <= 8; i++) {
            hp[i] = poisson(homeGoals, i);
            ap[i] = poisson(awayGoals, i);
          }

          let h = 0, d = 0, a = 0;
          let over15 = 0, over25 = 0, btts = 0;
          let best = { probability: -1, home: 0, away: 0 };

          for (let x = 0; x <= 8; x++) {
            for (let y = 0; y <= 8; y++) {
              const p = hp[x] * ap[y];

              if (x > y) h += p;
              else if (x === y) d += p;
              else a += p;

              if (x + y >= 2) over15 += p;
              if (x + y >= 3) over25 += p;
              if (x > 0 && y > 0) btts += p;

              if (x <= 5 && y <= 5 &&
                  p > best.probability) {
                best = { probability: p, home: x, away: y };
              }
            }
          }

          const percent = n =>
            Math.round(n * 100);

          return {
            available: true,
            homeWin: percent(h),
            draw: percent(d),
            awayWin: percent(a),
            over15: percent(over15),
            over25: percent(over25),
            btts: percent(btts),
            correctScore: best.home + "-" + best.away,
            expectedHomeGoals: Number(homeGoals.toFixed(2)),
            expectedAwayGoals: Number(awayGoals.toFixed(2)),
            sampleSize: {
              home: home.played,
              away: away.played
            },
            confidence: Math.min(home.played, away.played) >= 5
              ? "Medium"
              : "Low"
          };
        }

        const matches = (todayData.matches || []).map(match => ({
          ...match,
          prediction: analyse(match)
        }));

        return json({
          date: today,
          count: matches.length,
          matches,
          source: "football-data.org",
          disclaimer: "Predictions are statistical estimates, not guarantees."
        });

      } catch (error) {
        return json({
          error: error.message
        }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300"
    }
  });
}
