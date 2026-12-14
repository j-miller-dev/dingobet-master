import logger from "../lib/logger.js";
import { env } from "../config/env.js";

// Relevant fields of The Odds API responses. `type` aliases (not interfaces) so they
// stay assignable to Prisma's JSON input type when stored as snapshot outcomes.
export type OddsApiSport = {
  key: string;
  group?: string;
  title: string;
  description?: string;
  active: boolean;
  has_outrights?: boolean;
};
export type OddsApiOutcome = { name: string; price: number; point?: number };
export type OddsApiMarket = { key: string; outcomes: OddsApiOutcome[] };
export type OddsApiBookmaker = { key: string; title?: string; markets: OddsApiMarket[] };
export type OddsApiEvent = {
  id: string;
  sport_key: string;
  commence_time: string;
  home_team: string;
  away_team: string;
  bookmakers: OddsApiBookmaker[];
};
export type OddsApiScore = {
  id: string;
  home_team: string;
  away_team: string;
  completed: boolean;
  scores: { name: string; score: string }[] | null;
};

export const fetchSports = async (): Promise<OddsApiSport[]> => {
  try {
    const response = await fetch(
      `${env.ODDS_API_BASE_URL}/sports?apiKey=${env.ODDS_API_KEY}`,
    );
    if (!response.ok) {
      throw new Error("Network response was not ok");
    }
    const data = (await response.json()) as OddsApiSport[];
    logger.debug({ count: data.length }, "fetchSports response");
    return data;
  } catch (error) {
    logger.error({ err: error }, "fetchSports failed");
    throw error;
  }
};

// Scores response shape (relevant fields only...)
// {id, home_team, away_team, completed, scores: [{name, score}]}
export const fetchScores = async (sportKey: string): Promise<OddsApiScore[]> => {
  const response = await fetch(
    `${env.ODDS_API_BASE_URL}/sports/${sportKey}/scores?apiKey=${env.ODDS_API_KEY}&daysFrom=3`,
  );
  if (!response.ok) throw new Error(`fetchScores failed: ${response.status}`);
  return response.json() as Promise<OddsApiScore[]>;
};

export const fetchEvents = async (sportKey: string): Promise<OddsApiEvent[]> => {
  try {
    const response = await fetch(
      `${env.ODDS_API_BASE_URL}/sports/${sportKey}/odds?apiKey=${env.ODDS_API_KEY}&regions=au&markets=h2h,spreads,totals`,
    );
    if (!response.ok) {
      throw new Error("network response was not ok");
    }
    const data = (await response.json()) as OddsApiEvent[];
    logger.debug({ sport: sportKey, count: data.length }, "fetchEvents response");
    return data;
  } catch (error) {
    logger.error({ err: error, sport: sportKey }, "fetchEvents failed");
    throw error;
  }
};
