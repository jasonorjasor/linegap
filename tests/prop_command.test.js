const { test } = require('node:test');
const assert = require('node:assert/strict');
const { STATS, buildMatchupEmbed, buildPropEmbed, createPropCommand, definition, suggestions } = require('../src/js/prop_command');
const { UserError, createQueue, getReport } = require('../src/js/player_report');
const { register } = require('../src/js/register_commands');

const part = (label, games, over) => ({ label, games, over, under: games - over, tie: 0, average: 24.5, median: 24, minutes: 34 });
const report = { player: { id: 1, name: 'Luka Dončić', team: 'LAL' }, stat: 'Points', line: 25.5, season: '2026-27', currentSeason: true,
  fetchedAt: '2026-12-20T08:00:00Z', windows: [part('Last 5', 5, 3), part('Season', 20, 9)], splits: [part('Home', 11, 6)], games: [{ value: 30 }, { value: 20 }] };
const players = [{ id: 1, name: 'Luka Dončić', team: 'LAL' }, { id: 2, name: 'Luke Kennard', team: 'MEM' }, { id: 3, name: 'Kel\'el Ware', team: 'MIA' }];

function interaction({ user = 'a', stat = 'Points' } = {}) {
  const calls = [];
  const note = name => async value => { calls.push([name, value]); };
  return { calls, user: { id: user }, reply: note('reply'), deferReply: note('defer'), editReply: note('edit'), respond: note('respond'),
    options: { getString: name => (name === 'stat' ? stat : '1'), getNumber: () => 25.5, getFocused: () => ({ name: 'player', value: 'luk' }) } };
}

test('the command fits Discord\'s rules', () => {
  const json = definition.toJSON();
  assert.equal(json.name, 'prop');
  assert.deepEqual(json.options.map(option => [option.name, option.required]), [['player', true], ['stat', true], ['line', true]]);
});

test('suggestions ignore accents, put close matches first, and stay within 25', () => {
  assert.deepEqual(suggestions({ name: 'player', value: 'doncic' }, players), [{ name: 'Luka Dončić (LAL)', value: '1' }]);
  assert.deepEqual(suggestions({ name: 'player', value: 'luk' }, players).map(choice => choice.value), ['1', '2']);
  assert.equal(suggestions({ name: 'player', value: 'kelel' }, players).length, 1);
  assert.equal(suggestions({ name: 'stat', value: 'reb' }, [])[0].value, 'Rebounds');
  assert.ok(suggestions({ name: 'stat', value: 'asts' }, []).some(choice => choice.value === 'Pts+Rebs+Asts'));
  assert.ok(STATS.length > 25);
  assert.equal(suggestions({ name: 'stat', value: '' }, []).length, 25);
  assert.deepEqual(suggestions({ name: 'player', value: 'zzz' }, players), []);
});

test('a result answers within Discord\'s limit, then shows the record and chart', async () => {
  const asked = [];
  const command = createPropCommand({ getPlayers: () => players, getReport: async request => { asked.push(request); return { report, chart: Buffer.from('png') }; } });
  const event = interaction({ stat: 'points' });
  await command.execute(event);
  assert.deepEqual(event.calls.map(call => call[0]), ['defer', 'edit']);
  assert.deepEqual(asked, [{ player: '1', stat: 'Points', line: 25.5 }]);
  const sent = event.calls[1][1];
  assert.match(sent.files[0].description, /30, 20/);
  assert.deepEqual(sent.allowedMentions, { parse: [] });
  const embed = sent.embeds[0].toJSON();
  assert.equal(embed.title, 'Luka Dončić (LAL): Points 25.5');
  assert.match(embed.fields[0].value, /\*\*3\*\* over, \*\*2\*\* under\n60% over in 5 games/);
  assert.match(embed.footer.text, /not a prediction/);
});

test('last season\'s numbers are labeled', () => {
  const embed = buildPropEmbed({ ...report, season: '2025-26', currentSeason: false }).toJSON();
  assert.match(embed.description, /No games yet this season\. These are from 2025-26/);
});

const matchup = { game: { start: '2026-12-24T00:30:00Z', home: true, opponent: 'UTA' }, defense: [117.43, 26, 30],
  position: { label: 'guards', allows: [18.54, 30, 30] }, plays: [{ label: 'Isolation', share: 0.168, points: 0.736, allows: [0.783, 3, 30] }] };

test('the matchup shows the opponent, position, play types and shot chart', async () => {
  const command = createPropCommand({ getPlayers: () => players, getReport: async () => ({ report: { ...report, matchup }, chart: Buffer.from('a'), shots: Buffer.from('b') }) });
  const event = interaction();
  await command.execute(event);
  const sent = event.calls[1][1];
  assert.deepEqual(sent.files.map(file => file.name), ['report.png', 'shots.png']);
  const embed = sent.embeds[1].toJSON();
  assert.equal(embed.title, 'Next: vs UTA');
  assert.equal(embed.description, '<t:1798072200:f>');
  assert.equal(embed.image.url, 'attachment://shots.png');
  assert.deepEqual(embed.fields.map(field => field.value), [
    '**117.4** a game to all players, 5th most\n**18.5** per 36 minutes to guards, most',
    '**Isolation** (17% of plays): 0.74 points each. UTA allows 0.78, 3rd fewest.']);
});

test('the matchup shows only what is known', () => {
  assert.equal(buildMatchupEmbed(report, false), null);
  assert.equal(buildMatchupEmbed({ ...report, matchup: { game: matchup.game, defense: null } }, false), null);
  const chartOnly = buildMatchupEmbed({ ...report, matchup: { game: null, defense: null, plays: [] } }, true).toJSON();
  assert.equal(chartOnly.title, 'Shot chart');
  assert.equal(chartOnly.fields, undefined);
});

test('people see helpful errors, never internal ones', async () => {
  const logged = [];
  for (const [error, expected] of [[new UserError('Pick one from the list.'), /Pick one/], [new Error('C:\\secret\\path'), /NBA stats are not responding/]]) {
    const command = createPropCommand({ getPlayers: () => [], getReport: async () => { throw error; }, log: (...args) => logged.push(args) });
    const event = interaction();
    await command.execute(event);
    assert.match(event.calls[1][1].content, expected);
    assert.doesNotMatch(event.calls[1][1].content, /secret/);
  }
  assert.equal(logged.length, 1);
  const unsupported = interaction({ stat: 'Dunks' });
  await createPropCommand({ getPlayers: () => [], getReport: () => assert.fail('must not run') }).execute(unsupported);
  assert.match(unsupported.calls[1][1].content, /not supported/);
});

test('one person cannot flood the bot, and others are unaffected', async () => {
  let time = 0;
  const command = createPropCommand({ now: () => time, getPlayers: () => [], getReport: async () => ({ report, chart: Buffer.from('png') }) });
  await command.execute(interaction());
  const second = interaction();
  await command.execute(second);
  assert.match(second.calls[0][1].content, /Try again in 5 seconds/);
  const other = interaction({ user: 'b' });
  await command.execute(other);
  assert.equal(other.calls[0][0], 'defer');
  time = 5000;
  const later = interaction();
  await command.execute(later);
  assert.equal(later.calls[0][0], 'defer');
});

test('the queue limits work, recovers from failures and turns away overflow', async () => {
  const queue = createQueue({ running: 1, waiting: 1 });
  let finish;
  const first = queue(() => new Promise((_, reject) => { finish = reject; }));
  const second = queue(async () => 'done');
  await assert.rejects(queue(async () => 'extra'), UserError);
  finish(new Error('failed'));
  await assert.rejects(first, /failed/);
  assert.equal(await second, 'done');
});

test('typed text cannot become a program option, and temporary charts are removed', async () => {
  const fs = require('fs');
  let file;
  const run = async args => {
    assert.equal(args[0], '--player=--list-players');
    file = args[3].replace('--chart=', '');
    fs.writeFileSync(file, 'png');
    return { report };
  };
  assert.equal((await getReport({ player: '--list-players', stat: 'Points', line: 1 }, { run })).chart.toString(), 'png');
  assert.equal(fs.existsSync(file), false);
});

test('registration adds to the channel\'s server without replacing other commands', async () => {
  const posts = [];
  const rest = { get: async route => (route.startsWith('/channels/') ? { guild_id: 'server' } : { id: 'app' }), post: async (route, { body }) => posts.push([route, body.name]) };
  assert.deepEqual(await register({ rest, channelId: '9' }), ['/prop', '/results']);
  assert.deepEqual(posts, [['/applications/app/guilds/server/commands', 'prop'], ['/applications/app/guilds/server/commands', 'results']]);
  await assert.rejects(register({ rest: { ...rest, get: async () => ({ id: 'dm' }) }, channelId: '9' }), /channel in a server/);
});
