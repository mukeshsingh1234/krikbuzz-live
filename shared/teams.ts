/** Fictional squads: the demo is simulated, so no real player gets invented stats. */
export interface Player { name: string; bat: number; bowl: boolean }
export interface Team { code: string; name: string; players: Player[] }

const team = (code: string, name: string, list: string): Team => ({
  code,
  name,
  players: list.split(',').map((raw, i) => {
    const bowl = raw.includes('*');
    // Batting skill falls down the order: 1.0 for openers to about 0.4 for the tail.
    return { name: raw.replace('*', '').trim(), bat: Math.max(0.4, 1.05 - i * 0.065), bowl };
  }),
});

export const TEAMS: Record<string, Team> = {
  MUM: team('MUM', 'Mumbai Mariners', 'Arjun Salvi,Kabir Naik,Rohan Pradhan,Dev Kulkarni,Ishaan More,Neel Gawde*,Sameer Shaikh*,Yash Tambe*,Farhan Qazi*,Omkar Jadhav*,Vikram Bhosle*'),
  DEL: team('DEL', 'Delhi Dynamos', 'Karan Sethi,Aditya Rawat,Manav Khurana,Nikhil Bedi,Harsh Vohra,Zaid Ansari*,Pranav Tyagi*,Gurnoor Gill*,Tarun Mehra*,Imran Siddiqui*,Lakshay Dahiya*'),
  CHE: team('CHE', 'Chennai Chargers', 'Ashwath Raman,Surya Narayanan,Vignesh Iyer,Dinesh Pillai,Bharath Selvam,Joel Mathew*,Kishore Kumaran*,Arun Prakash*,Naveen Raj*,Hari Shankar*,Mugil Vannan*'),
  KOL: team('KOL', 'Kolkata Knights', 'Sourish Dutta,Anik Ghosh,Rishav Sen,Debjit Roy,Tanmoy Pal,Akash Mondal*,Shayan Haldar*,Arko Bose*,Rehan Mollah*,Subho Das*,Pritam Kar*'),
};

/** Teams swap who bats first on every game of a looping match. */
export function innings(teams: readonly [string, string], game: number, inn: number): { bat: Team; bowl: Team } {
  const first = (game + inn) % 2 === 0 ? 0 : 1;
  return { bat: TEAMS[teams[first]!]!, bowl: TEAMS[teams[1 - first]!]! };
}
