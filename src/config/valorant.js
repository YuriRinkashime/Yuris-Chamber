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

// Static reference for ROTATION. Check the agent kits and Arsenal when updating the patch.
const kit = (signature, ultimate, abilities) => ({ signature, ultimate, abilities });
export const AGENT_KITS = {
  Phoenix: kit('Curveball flashes around corners.', 'Run It Back returns you to your starting mark.', 'Blaze walls off sightlines. Hot Hands burns enemies and heals you.'),
  Jett: kit('Tailwind primes a directional dash.', 'Blade Storm throws precise knives that refresh on primary kills.', 'Cloudburst hides your entry. Updraft reaches high angles.'),
  Reyna: kit('Spend a Soul Orb to heal with Devour or escape with Dismiss.', 'Empress speeds up combat and empowers Soul Orb effects.', 'Leer nearsights enemies looking at the eye.'),
  Raze: kit('Paint Shells scatters explosive clusters.', 'Showstopper fires an explosive rocket.', 'Boom Bot hunts nearby enemies. Blast Pack launches you over cover.'),
  Yoru: kit('Gatecrash sends a teleport tether or fakes the sound.', 'Dimensional Drift lets you scout unseen.', 'Fakeout sends a decoy. Blindside flashes after a bounce.'),
  Neon: kit('High Gear lets you sprint and slide.', 'Overdrive fires a precise electric beam while moving.', 'Relay Bolt stuns at each bounce. Fast Lane creates a covered path.'),
  Iso: kit('Double Tap grants a shield that blocks one damage instance.', 'Kill Contract pulls an opponent into a duel.', 'Undercut makes targets vulnerable. Contingency blocks shots as it advances.'),
  Waylay: kit('Refract marks a point to safely zip back to.', 'Convergent Paths hinders targets along a wide lane.', 'Lightspeed chains dashes. Saturate slows movement and handling.'),
  Hush: kit('Flow pulls you toward a floating anchor.', 'Suspension lifts players caught in its blast.', 'Steer Flashbulb to blind or Displacement to pull players together.'),

  Sova: kit('Recon Bolt scans enemies in sight of the dart.', 'Hunter’s Fury fires three blasts through terrain.', 'Owl Drone tags targets. Shock Bolt damages tucked opponents.'),
  Breach: kit('Fault Line charges a stun through walls.', 'Rolling Thunder knocks up and concusses players in waves.', 'Flashpoint blinds through cover. Aftershock clears tight corners.'),
  Skye: kit('Guiding Light sends a steerable flash that confirms hits.', 'Seekers track and nearsight up to three enemies.', 'Trailblazer scouts and stuns. Regrowth heals nearby allies.'),
  'KAY/O': kit('ZERO/point suppresses enemies around a thrown blade.', 'NULL/cmd pulses suppression and allows allies to revive you.', 'FLASH/drive blinds. FRAG/ment pulses damage in a zone.'),
  Fade: kit('Haunt reveals enemies and leaves trails.', 'Nightfall deafens and decays enemies while marking their paths.', 'Seize tethers players. Prowlers follow trails and nearsight.'),
  Gekko: kit('Dizzy splashes plasma over enemy vision.', 'Thrash lunges and detains players on impact.', 'Wingman can plant or defuse. Mosh Pit explodes after a delay.'),
  Tejo: kit('Guided Salvo strikes selected map locations.', 'Armageddon sends explosions down a chosen path.', 'Stealth Drone reveals and suppresses. Special Delivery concusses.'),

  Brimstone: kit('Sky Smoke drops dense smoke at selected locations.', 'Orbital Strike burns a circular area through cover.', 'Incendiary denies space. Stim Beacon boosts nearby teammates.'),
  Viper: kit('Toxic Screen raises a long fuel-powered wall.', 'Viper’s Pit blankets an area in decaying fog.', 'Poison Cloud blocks vision. Snake Bite damages and weakens targets.'),
  Omen: kit('Dark Cover places rechargeable smoke at range.', 'From the Shadows teleports across the map and can be cancelled.', 'Paranoia nearsights through walls. Shrouded Step teleports a short distance.'),
  Astra: kit('Nebula turns a placed star into smoke. Dissipate recalls it.', 'Cosmic Divide blocks bullets and heavily dampens sound.', 'Gravity Well pulls players in. Nova Pulse concusses them.'),
  Harbor: kit('Cove places smoke that can become a breakable shield.', 'Reckoning advances a wall that slows and nearsights.', 'Steer High Tide to cut sightlines. Storm Surge disrupts grouped players.'),
  Clove: kit('Ruse places smokes even after death.', 'Not Dead Yet revives you temporarily. Secure a kill or damaging assist to stay alive.', 'Meddle decays targets. Pick-me-up grants haste and temporary health.'),
  Miks: kit('Waveform places smoke from the tactical map.', 'Bassquake knocks players back, slows and deafens them.', 'Harmonize boosts tempo with an ally. M-pulse can heal or concuss.'),

  Sage: kit('Healing Orb restores health to an ally or yourself.', 'Resurrection brings a fallen teammate back.', 'Barrier Orb builds cover. Slow Orb stalls a push.'),
  Cypher: kit('Spycam watches a lane and fires tracking darts.', 'Neural Theft reveals enemy positions from a fallen opponent.', 'Trapwire catches flankers. Cyber Cage obscures movement.'),
  Killjoy: kit('Turret watches a cone and fires at enemies.', 'Lockdown detains enemies still in range after the countdown.', 'Alarmbot applies vulnerability. Nanoswarm damages an area on activation.'),
  Chamber: kit('Rendezvous teleports you back to a nearby anchor.', 'Tour De Force equips a sniper that leaves slow fields on kills.', 'Trademark slows intruders. Headhunter equips a scoped pistol.'),
  Deadlock: kit('Barrier Mesh blocks movement but allows bullets through.', 'Annihilation reels in a trapped enemy unless the cocoon breaks.', 'Sonic Sensor reacts to noise. GravNet forces a crouch.'),
  Vyse: kit('Arc Rose is a reusable flash placed on a surface.', 'Steel Garden jams enemy primary weapons.', 'Shear walls off crossings. Razorvine punishes movement.'),
  Veto: kit('Interceptor destroys eligible enemy utility in sight.', 'Evolution adds regeneration and protection from debuffs.', 'Crosscut sets a teleport. Chokehold tethers and deafens intruders.'),
};

export const MAP_GUIDES = {
  Abyss: 'A / B · Watch A Bridge and B Danger near the drops. Mid Library connects rotations.',
  Bind: 'A / B · Split A through Showers and Short or B through Hookah and Long. Teleporters replace Mid.',
  Corrode: 'A / B · Clear A Main and B Main. Hold Mid control to pressure the links into both sites.',
  Haven: 'A / B / C · Combine A Long and Short, pressure B through Mid, or split C via Garage and Long.',
  Lotus: 'A / B / C · Contest A Rubble and C Mound. Listen for rotating doors around A Tree and C.',
  Summit: 'A / B · Watch A Garden and B Tower. Mid Fountain and Window are key rotation calls.',
  Sunset: 'A / B · Contest Mid Courtyard for B Market. Watch A Elbow when pushing A Main.',
  Ascent: 'A / B · Mid Catwalk leads toward A Tree. Use Market to split B and check Boathouse.',
  Breeze: 'A / B · Check both A Pyramids. Mid Nest overlooks the path toward B Tunnel.',
  Fracture: 'A / B · Attack from both ends using A Dish and Main or B Arcade and Main.',
  Icebox: 'A / B · Clear A Nest and Rafters. B Yellow faces Long, with Tube above Mid.',
  Pearl: 'A / B · Mid Art opens A Link. Split B from Mid Doors and the long lane at B Ramp.',
  Split: 'A / B · Contest Mid for Vents or Mail. Watch both Heaven angles and B Garage.',
};

// Primary fire in the first damage band. Shotgun values are per pellet.
function gun(category, credits, mode, magazine, range, head, body, leg) {
  return { category, credits, mode, magazine, range, damage: { head, body, leg } };
}

export const WEAPONS = {
  Classic: gun('Sidearm', 0, 'Semi-auto / burst', 12, 30, 78, 26, 22),
  Shorty: gun('Sidearm', 300, 'Semi-auto shotgun', 2, 7, 22, 11, 9),
  Frenzy: gun('Sidearm', 450, 'Automatic', 13, 20, 78, 26, 22),
  Ghost: gun('Sidearm', 500, 'Semi-auto', 15, 30, 105, 30, 26),
  Sheriff: gun('Sidearm', 800, 'Semi-auto', 6, 30, 160, 55, 47),
  Bandit: gun('Sidearm', 600, 'Semi-auto', 8, 10, 152, 39, 33),
  Stinger: gun('SMG', 1100, 'Automatic / burst ADS', 20, 15, 68, 27, 23),
  Spectre: gun('SMG', 1600, 'Automatic', 30, 15, 78, 26, 22),
  Bucky: gun('Shotgun', 850, 'Pump-action', 5, 8, 34, 17, 14),
  Judge: gun('Shotgun', 1850, 'Automatic', 5, 10, 34, 17, 14),
  Bulldog: gun('Rifle', 2050, 'Automatic / burst ADS', 24, 50, 116, 35, 30),
  Guardian: gun('Rifle', 2250, 'Semi-auto', 12, 50, 195, 65, 49),
  Phantom: gun('Rifle', 2900, 'Automatic', 30, 20, 156, 39, 33),
  Vandal: gun('Rifle', 2900, 'Automatic', 25, 50, 160, 40, 34),
  Warden: gun('Rifle', 2900, 'Automatic · 2x zoom', 18, 50, 200, 50, 42),
  Marshal: gun('Sniper', 950, 'Lever-action', 5, 50, 202, 101, 86),
  Operator: gun('Sniper', 4700, 'Bolt-action', 5, 50, 255, 150, 120),
  Outlaw: gun('Sniper', 2400, 'Semi-auto', 2, 50, 238, 140, 119),
  Ares: gun('Heavy', 1600, 'Automatic', 50, 30, 75, 30, 26),
  Odin: gun('Heavy', 3200, 'Automatic', 100, 30, 95, 38, 32),
  'Tactical Knife': 'Melee',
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
