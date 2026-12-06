
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Serve website files.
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
      return json({ error: "Method not allowed" }, 405);
    }

    if (!env.FOOTBALL_API_KEY) {
      return json({
        error: "FOOTBALL_API_KEY is missing in Cloudflare secrets."
      }, 500);
    }

    try {
      // Uganda date.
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

      // Longer history window: six months.
      const historyStart = shiftDate(today, -180);
      const yesterday = shiftDate(today, -1);

      // Football-data.org request helper.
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
            `Football API error (${response.status}): ${message.slice(0, 250)}`
          );
        }

        return response.json();
      }

      // 1. Retrieve today's and tomorrow's fixtures.
      const fixtureData = await apiFetch(
        `/matches?dateFrom=${today}&dateTo=${tomorrow}&limit=500`
      );

      const fixtures = Array.isArray(fixtureData.matches)
        ? fixtureData.matches
        : [];

      // 2. Identify competitions in the fixtures.
      const competitionCodes = [
        ...new Set(
          fixtures
            .map(m => m.competition?.code)
            .filter(Boolean)
        )
      ];

      // 3. Retrieve history separately for each competition.
      // This avoids one combined 500-match result being truncated.
      const history = [];
      const historyErrors = [];

      const competitionResults = await Promise.all(
        competitionCodes.map(async code => {
          try {
            const data = await apiFetch(
              `/matches?dateFrom=${historyStart}&dateTo=${yesterday}&status=FINISHED&competitions=${encodeURIComponent(code)}&limit=500`
            );

            return {
              code,
              matches: Array.isArray(data.matches)
                ? data.matches
                : []
            };
          } catch (error) {
            historyErrors.push({
              competition: code,
              error: error.message
            });

            return {
              code,
              matches: []
            };
          }
        })
      );

      for (const result of competitionResults) {
        history.push(...result.matches);
      }

      // Remove duplicate matches.
      const uniqueHistory = [
        ...new Map(
          history.map(m => [m.id, m])
        ).values()
      ];

      // 4. Calculate a team's last five completed matches.
      function teamStats(teamId, beforeDate) {
        const recent = uniqueHistory
          .filter(m => {
            if (m.status !== "FINISHED") return false;

            const kickoff = new Date(m.utcDate);

            if (Number.isNaN(kickoff.getTime())) return false;
            if (kickoff >= beforeDate) return false;

            return (
              m.homeTeam?.id === teamId ||
              m.awayTeam?.id === teamId
            );
          })
          .sort(
            (a, b) =>
              new Date(b.utcDate) - new Date(a.utcDate)
          )
          .slice(0, 5);

        let gf = 0;
        let ga = 0;
        let played = 0;

        for (const m of recent) {
          const hg = m.score?.fullTime?.home;
          const ag = m.score?.fullTime?.away;

          if (!Number.isFinite(hg) || !Number.isFinite(ag)) {
            continue;
          }

          if (m.homeTeam.id === teamId) {
            gf += hg;
            ga += ag;
          } else {
            gf += ag;
            ga += hg;
          }

          played++;
        }

        return {
          played,
          gf: played ? gf / played : 0,
          ga: played ? ga / played : 0
        };
      }

      // 5. Poisson probability calculations.
      function factorial(n) {
        let result = 1;
        for (let i = 2; i <= n; i++) result *= i;
        return result;
      }

      function poisson(goals, expected) {
        return (
          Math.exp(-expected) *
          Math.pow(expected, goals) /
          factorial(goals)
        );
      }

      // 6. Analyse each fixture.
      function analyse(match) {
        const kickoff = new Date(match.utcDate);
        const homeId = match.homeTeam?.id;
        const awayId = match.awayTeam?.id;

        if (
          !homeId ||
          !awayId ||
          Number.isNaN(kickoff.getTime())
        ) {
          return {
            available: false,
            reason: "Missing fixture or team information."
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

        homeGoals = Math.max(0.2, Math.min(3.5, homeGoals));
        awayGoals = Math.max(0.2, Math.min(3.5, awayGoals));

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

      // 7. Return upcoming fixtures only.
      const matches = fixtures
        .filter(m => {
          if (!m.utcDate) return false;

          const kickoff = new Date(m.utcDate);
          if (Number.isNaN(kickoff.getTime())) return false;

          const date = ugandaDate(kickoff);

          return (
            (date === today || date === tomorrow) &&
            ["SCHEDULED", "TIMED"].includes(m.status)
          );
        })
        .sort(
          (a, b) =>
            new Date(a.utcDate) - new Date(b.utcDate)
        )
        .map(m => ({
          ...m,
          prediction: analyse(m)
        }));

      const availablePredictions = matches.filter(
        m => m.prediction.available
      ).length;

      return json({
        success: true,
        date: today,
        tomorrow,
        timezone: "Africa/Kampala",
        count: matches.length,
        predictionsAvailable: availablePredictions,
        historyMatches: uniqueHistory.length,
        historyStart,
        competitions: competitionCodes,
        historyErrors,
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
