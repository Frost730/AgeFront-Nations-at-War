import os from 'os';

const VIRTUAL_ADAPTER_PATTERN = /(vethernet|wsl|docker|hyper-v|vmware|virtualbox|vbox|tailscale|zerotier|hamachi|nordlynx|wireguard|tun\b|tap\b|loopback|teredo|isatap|bluetooth)/i;

function isPrivateRfc1918(ip: string): boolean {
  const parts = ip.split('.').map(n => parseInt(n, 10));
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function isLinkLocalApipa(ip: string): boolean {
  return ip.startsWith('169.254.');
}

function scoreInterface(name: string, ip: string): number {
  let score = 0;
  if (VIRTUAL_ADAPTER_PATTERN.test(name)) score -= 100;
  if (/(wi-?fi|wlan|wireless)/i.test(name)) score += 30;
  else if (/(ethernet|eth\d|en\d|lan)/i.test(name)) score += 25;

  if (ip.startsWith('192.168.')) score += 40;
  else if (ip.startsWith('10.')) score += 30;
  else if (isPrivateRfc1918(ip)) score += 20;
  else score -= 10;

  return score;
}

export interface LocalIpCandidate {
  name: string;
  address: string;
  score: number;
}

export function getLocalIpCandidates(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): LocalIpCandidate[] {
  const candidates: LocalIpCandidate[] = [];
  for (const name of Object.keys(interfaces)) {
    const ifaceList = interfaces[name];
    if (!ifaceList) continue;
    for (const iface of ifaceList) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (!iface.address || isLinkLocalApipa(iface.address)) continue;
      candidates.push({
        name,
        address: iface.address,
        score: scoreInterface(name, iface.address)
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

export function getLocalIpAddress(
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>
): string {
  const candidates = getLocalIpCandidates(interfaces);
  return candidates.length > 0 ? candidates[0].address : '127.0.0.1';
}
