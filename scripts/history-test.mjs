import { scanChannel } from '../src/history.js';

const mk = (content) => ({ content, embeds: [] });
const msgs = [
  mk('✅ Track `chrome hearts`|`Length: 02:27` selected by **al4dro**'),
  mk('✅ Track `chrome hearts`|`Length: 02:27` selected by **chepuha40**'),
  mk('✅ Track `chrome hearts`|`Length: 02:27` selected by **eara**'),
  mk('✅ Track `Фуррибой`|`Length: 03:01` selected by **eara**'),
  mk('✅ Track `Фуррибой`|`Length: 03:01` selected by **anusito**'),
  mk('✅ Track `Kai Angel - gladiator (Official Music Video)`|`Length: 02:10` selected by **al4dro**'),
  mk('просто болтовня'),
  mk('https://youtu.be/4Ua1g8hU81A'),
];

const batch = {
  size: msgs.length,
  values: () => msgs.values(),
  last: () => ({ id: '999' }),
};
let served = false;
const channel = { messages: { fetch: async () => (served ? { size: 0, values: () => [].values(), last: () => ({ id: '0' }) } : ((served = true), batch)) } };

const top = await scanChannel(channel, { limit: 100 });
console.log('треков:', top.length);
for (const t of top) console.log(` ${t.count}x  id=${t.id || '-'}  ${t.title}`);
if (top.length !== 4) throw new Error('ожидалось 4 записи');
if (top[0].title !== 'chrome hearts' || top[0].count !== 3) throw new Error('частота считается неверно');
if (!top.some((t) => t.id === '4Ua1g8hU81A')) throw new Error('ссылка потерялась');
console.log('OK: названия и ссылки считаются вместе');
