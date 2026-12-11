#!/usr/bin/env node
/**
 * Read-only Anycubic Kobra X LAN MQTT Sniffer.
 * Usage: node scripts/sniff-kobrax.mjs 192.168.10.207
 *
 * 1. Calls GET http://<ip>:18910/info + signed POST /ctrl (AES-128-CBC decrypt)
 * 2. Connects to mqtts://<ip>:9883 and subscribes to `#`
 * 3. Sends read-only `query` / `getInfo` requests (info, tempature, status, multiColorBox, light, fan, axis)
 * 4. Prints EVERY full incoming JSON packet (including live updates when you tap buttons on the touchscreen or Anycubic Slicer Next!)
 */
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import mqtt from 'mqtt';

const ip = process.argv[2] || '192.168.10.207';
const logPath = resolve(process.cwd(), 'kobrax-mqtt-dump.log');
const logStream = createWriteStream(logPath, { flags: 'w', encoding: 'utf8' });
const writeLog = (text) => {
  process.stdout.write(text);
  logStream.write(text);
};

function computeSign(token, ts, nonce) {
  const inner = createHash('md5').update(token.slice(0, 16), 'utf8').digest('hex');
  return createHash('md5').update(`${inner}${ts}${nonce}`, 'utf8').digest('hex');
}

function decryptInfo(encryptedInfo, baseToken, ivToken) {
  const key = Buffer.from(baseToken.slice(16, 32), 'utf8');
  const ivs = [];
  if (ivToken && ivToken.length >= 16) {
    ivs.push(Buffer.from(ivToken.slice(0, 16), 'utf8'));
    ivs.push(Buffer.from(ivToken.slice(-16), 'utf8'));
    ivs.push(createHash('md5').update(ivToken, 'utf8').digest());
  }
  ivs.push(Buffer.from(baseToken.slice(0, 16), 'utf8'), key, Buffer.alloc(16, 0));

  for (const enc of ['base64', 'hex']) {
    const buf = Buffer.from(encryptedInfo, enc);
    if (!buf.length || buf.length % 16 !== 0) continue;
    for (const iv of ivs) {
      try {
        const d = createDecipheriv('aes-128-cbc', key, iv);
        const plain = Buffer.concat([d.update(buf), d.final()]).toString('utf8');
        return JSON.parse(plain);
      } catch {
        /* try next */
      }
    }
  }
  return null;
}

async function main() {
  console.log(`\n[1] Fetching http://${ip}:18910/info ...`);
  const infoRes = await fetch(`http://${ip}:18910/info`, { signal: AbortSignal.timeout(5000) });
  const info = await infoRes.json();
  console.log('[1] /info response:\n', JSON.stringify(info, null, 2));

  const token = String(info.token || '');
  const modelId = String(info.modelId ?? info.model_id ?? '20030');
  let deviceId = String(info.cn ?? info.device_id ?? '');
  let broker = `mqtts://${ip}:9883`;
  let username;
  let password = token;
  let cert;
  let key;

  if (token.length >= 32) {
    const ts = String(Date.now());
    const nonce = randomBytes(3).toString('hex');
    const did = randomBytes(16).toString('hex');
    const sign = computeSign(token, ts, nonce);
    const ctrlBase = info.ctrlInfoUrl || `http://${ip}:18910/ctrl`;
    const ctrlUrl = `${ctrlBase}?ts=${ts}&nonce=${nonce}&sign=${sign}&did=${did}`;
    console.log(`\n[2] Handshaking POST ${ctrlBase} ...`);
    const ctrlRes = await fetch(ctrlUrl, { method: 'POST', signal: AbortSignal.timeout(5000) });
    const ctrlJson = await ctrlRes.json();
    const dataObj = ctrlJson.data || ctrlJson;
    if (typeof dataObj.info === 'string') {
      const dec = decryptInfo(dataObj.info, token, dataObj.token);
      if (dec) {
        if (dec.broker) broker = dec.broker;
        username = dec.username;
        password = dec.password;
        if (dec.deviceId || dec.device_id) deviceId = dec.deviceId || dec.device_id;
        cert = dec.cert || dec.clientCert;
        key = dec.key || dec.clientKey;
        console.log(`[2] Decrypted MQTT creds OK (broker=${broker}, deviceId=${deviceId})`);
      }
    }
  }

  console.log(`\n[3] Connecting to ${broker} ... (Press Ctrl+C to stop)\n`);
  const client = mqtt.connect(broker, {
    clientId: `sniffer_${randomBytes(4).toString('hex')}`,
    username,
    password,
    cert,
    key,
    rejectUnauthorized: false,
    protocolVersion: 4,
  });

  client.on('connect', () => {
    console.log('[3] Connected! Subscribing to `#` and sending read-only queries...\n');
    client.subscribe('#', { qos: 1 });

    const send = (type, action, data = {}) => {
      const topic = `anycubic/anycubicCloud/v1/slicer/printer/${modelId}/${deviceId}/${type}`;
      client.publish(
        topic,
        JSON.stringify({
          type,
          action,
          timestamp: Date.now(),
          msgid: randomBytes(6).toString('hex'),
          data,
        }),
        { qos: 1 },
      );
    };

    send('info', 'query');
    send('status', 'query');
    send('tempature', 'query');
    send('light', 'query');
    send('fan', 'query');
    send('axis', 'query');
    send('multiColorBox', 'getInfo');
    console.log(`>>> Dang ghi FULL log (ca chieu gui tu Anycubic Slicer Next lan may in tra ve) vao: ${logPath}`);
    console.log('>>> Tip: Bam thu bat/tat den, chinh nhiet, tai nhua tren Anycubic Slicer Next hoac man hinh may in roi Ctrl+C!\n');
  });

  client.on('message', (topic, payload) => {
    const raw = payload.toString('utf8');
    let pretty = raw;
    try {
      pretty = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      /* raw text */
    }
    writeLog(
      `================ [${new Date().toLocaleTimeString()}] ${topic} ================\n${pretty}\n\n`,
    );
  });

  client.on('error', (err) => {
    console.error('[MQTT error]', err.message);
  });
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
