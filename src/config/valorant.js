export const RANKS = ['Unranked', 'Iron', 'Bronze', 'Silver', 'Gold', 'Platinum', 'Diamond', 'Ascendant', 'Immortal', 'Radiant'];

export const AGENTS_BY_ROLE = {
  Duelist: ['Phoenix', 'Jett', 'Reyna', 'Raze', 'Yoru', 'Neon', 'Iso', 'Waylay', 'Hush'],
  Initiator: ['Sova', 'Breach', 'Skye', 'KAY/O', 'Fade', 'Gekko', 'Tejo'],
  Controller: ['Brimstone', 'Viper', 'Omen', 'Astra', 'Harbor', 'Clove', 'Miks'],
  Sentinel: ['Sage', 'Cypher', 'Killjoy', 'Chamber', 'Deadlock', 'Vyse', 'Veto'],
};
export const AGENTS = Object.values(AGENTS_BY_ROLE).flat().sort();

export const ROTATION = 'V26 Act 6 · Patch 13.11';
export const COMP_MAPS = ['Abyss', 'Bind', 'Corrode', 'Haven', 'Lotus', 'Summit', 'Sunset'];
export const BENCHED_MAPS = ['Ascent', 'Breeze', 'Fracture', 'Icebox', 'Pearl', 'Split'];
export const MAPS = [...COMP_MAPS, ...BENCHED_MAPS];

export const WEAPONS = {
  Classic: 'Sidearm', Shorty: 'Sidearm', Frenzy: 'Sidearm', Ghost: 'Sidearm', Sheriff: 'Sidearm',
  Bandit: 'Sidearm · 600cr · 8-round magazine',
  Stinger: 'SMG', Spectre: 'SMG', Bucky: 'Shotgun', Judge: 'Shotgun',
  Bulldog: 'Rifle', Guardian: 'Rifle', Phantom: 'Rifle', Vandal: 'Rifle',
  Warden: 'Rifle · 2,900cr · 2x zoom · 18-round magazine\nDamage · 200 head / 50 body / 42 leg',
  Marshal: 'Sniper', Operator: 'Sniper', Outlaw: 'Sniper',
  Ares: 'Heavy', Odin: 'Heavy', 'Tactical Knife': 'Melee',
};

export const choices = names => names.map(name => ({ name, value: name }));
export const pick = items => items[Math.floor(Math.random() * items.length)];

export function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
