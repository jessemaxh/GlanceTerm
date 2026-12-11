import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { AsnConvert, OctetString } from '@peculiar/asn1-schema'
import * as x509 from '@peculiar/asn1-x509'

/**
 * Local certificate authority for remote access over LAN HTTPS.
 *
 * Why build certificates with @peculiar/asn1-x509 + Node crypto: Node can
 * parse but not build X.509. node-forge has no EC support and no
 * nameConstraints builder; @peculiar/x509 pulls in tsyringe, which needs the
 * global `reflect-metadata` polyfill in the main process; shelling out to
 * openssl/LibreSSL differs per OS (and isn't there on Windows). The
 * asn1-x509 schema package is pure JS (no native code), gives typed X.509
 * structures, and all key generation and signing stays in Node's crypto.
 *
 * Keys: ECDSA P-256, signatures ecdsa-with-SHA256.
 *
 * The CA is NAME-CONSTRAINED (critical): it may only certify private IPv4
 * addresses (10/8, 172.16/12, 192.168/16, 100.64/10). DNS names are confined
 * to the reserved `.invalid` TLD and IPv6 to the discard prefix 100::/64 —
 * an RFC 5280 constraint only restricts name forms that appear in the
 * permitted list, so each form we never use gets an unusable permitted
 * entry instead of being left open. So even a leaked CA key cannot mint a
 * certificate a trusting device would accept for a real website. Its EKU is
 * also limited to serverAuth.
 */

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2'
const OID_CN = '2.5.4.3'
const OID_O = '2.5.4.10'
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'

export const PERMITTED_IPV4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']
/** RFC 6761 reserved TLD: confines dNSName (no real DNS name fits). */
export const PERMITTED_DNS = 'invalid'
/** RFC 6666 discard-only prefix: confines iPAddress v6. */
export const PERMITTED_IPV6 = '100::/64'

export const CA_DAYS = 3650
/** ≤ 397 days: under Apple's 398-day cap for TLS leafs (and well under
 *  the 825-day limit Apple applies to every trusted TLS certificate). */
export const LEAF_DAYS = 397
/** Re-issue the leaf this long before it expires. */
export const LEAF_RENEW_MS = 30 * 24 * 3600_000

const DAY = 24 * 3600_000
const HOUR = 3600_000

function rdn (type: string, value: string): x509.RelativeDistinguishedName {
    return new x509.RelativeDistinguishedName([
        new x509.AttributeTypeAndValue({ type, value: new x509.AttributeValue({ utf8String: value }) }),
    ])
}

/** `O=GlanceTerm` — the permitted directoryName subtree. Every subject this
 *  CA issues starts with it (same encoding), so it stays inside. */
function orgName (): x509.Name {
    return new x509.Name([rdn(OID_O, 'GlanceTerm')])
}

function name (cn: string): x509.Name {
    return new x509.Name([rdn(OID_O, 'GlanceTerm'), rdn(OID_CN, cn)])
}

/** Name forms the CA's nameConstraints must cover (GeneralName CHOICE tags). */
export const CONSTRAINED_FORMS = ['rfc822Name', 'dNSName', 'directoryName', 'uniformResourceIdentifier', 'iPAddress'] as const

/** Which of CONSTRAINED_FORMS a CA certificate's permitted subtrees cover;
 *  an older CA missing some must be regenerated. */
export function constrainedForms (certPem: string): string[] {
    const cert = AsnConvert.parse(new crypto.X509Certificate(certPem).raw, x509.Certificate)
    const nc = cert.tbsCertificate.extensions?.find(e => e.extnID === x509.id_ce_nameConstraints)
    if (!nc?.critical) {
        return []
    }
    const parsed = AsnConvert.parse(nc.extnValue.buffer, x509.NameConstraints)
    const forms = new Set<string>()
    for (const t of parsed.permittedSubtrees ?? []) {
        for (const f of CONSTRAINED_FORMS) {
            if ((t.base as any)[f] !== undefined) {
                forms.add(f)
            }
        }
    }
    return CONSTRAINED_FORMS.filter(f => forms.has(f))
}

function ext (id: string, critical: boolean, value: unknown): x509.Extension {
    return new x509.Extension({ extnID: id, critical, extnValue: new OctetString(AsnConvert.serialize(value)) })
}

function serial (): ArrayBuffer {
    const b = crypto.randomBytes(16)
    b[0] &= 0x7f // positive INTEGER
    b[0] |= 0x01 // no leading zero byte
    return new Uint8Array(b).buffer
}

function spki (key: crypto.KeyObject): x509.SubjectPublicKeyInfo {
    const der = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' })
    return AsnConvert.parse(der, x509.SubjectPublicKeyInfo)
}

function keyId (key: crypto.KeyObject): ArrayBuffer {
    // RFC 5280 method 1: SHA-1 of the subjectPublicKey bits.
    const info = spki(key)
    return new Uint8Array(crypto.createHash('sha1').update(Buffer.from(info.subjectPublicKey)).digest()).buffer
}

function ipBytes (ip: string): Buffer {
    return Buffer.from(ip.split('.').map(Number))
}

function generalIp (bytes: Buffer): x509.GeneralName {
    // Encode as a raw [7] OCTET STRING: the schema's string converter only
    // understands plain addresses / CIDR text, not every constraint form.
    const raw = Buffer.concat([Buffer.from([0x87, bytes.length]), bytes])
    return AsnConvert.parse(raw, x509.GeneralName)
}

function generalIpAddress (ip: string): x509.GeneralName {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        throw new Error(`Not an IPv4 address: ${ip}`)
    }
    return generalIp(ipBytes(ip))
}

/** GeneralName iPAddress for a constraint: address + mask octets. */
function ipConstraint (cidr: string): x509.GeneralName {
    const [addr, bitsText] = cidr.split('/')
    const bits = Number(bitsText)
    if (addr.includes(':')) {
        const full = Buffer.alloc(32)
        // Only the discard prefix is used: 0100:0000:0000:0000::/64
        full.writeUInt16BE(0x0100, 0)
        for (let i = 0; i < 8; i++) {
            full[16 + i] = 0xff
        }
        return generalIp(full)
    }
    const mask = Buffer.alloc(4)
    for (let i = 0; i < 4; i++) {
        const b = Math.max(0, Math.min(8, bits - i * 8))
        mask[i] = 0xff << 8 - b & 0xff
    }
    return generalIp(Buffer.concat([ipBytes(addr), mask]))
}


function sign (tbs: x509.TBSCertificate, issuerKey: crypto.KeyObject): Buffer {
    const tbsDer = Buffer.from(AsnConvert.serialize(tbs))
    const sig = crypto.sign('sha256', tbsDer, issuerKey) // DER ECDSA-Sig-Value
    const cert = new x509.Certificate({
        tbsCertificate: tbs,
        signatureAlgorithm: new x509.AlgorithmIdentifier({ algorithm: OID_ECDSA_SHA256 }),
        signatureValue: new Uint8Array(sig).buffer,
    })
    return Buffer.from(AsnConvert.serialize(cert))
}

export function toPem (der: Buffer, label = 'CERTIFICATE'): string {
    const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')
    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

export interface IssuedCert {
    certPem: string
    keyPem: string
    notAfter: number
}

export function createCa (now = Date.now()): IssuedCert {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const subject = name(`GlanceTerm Local CA ${crypto.randomBytes(3).toString('hex')}`)
    const notBefore = now - HOUR
    const notAfter = notBefore + CA_DAYS * DAY
    const subtrees = [
        ...PERMITTED_IPV4.map(c => new x509.GeneralSubtree({ base: ipConstraint(c) })),
        new x509.GeneralSubtree({ base: ipConstraint(PERMITTED_IPV6) }),
        new x509.GeneralSubtree({ base: new x509.GeneralName({ dNSName: PERMITTED_DNS }) }),
        // Every other name form a verifier might match is confined too, so a
        // leaked key can't mint S/MIME (email), EAP (CN-only, matched as a
        // directoryName) or other certificates a trusting device accepts.
        new x509.GeneralSubtree({ base: new x509.GeneralName({ rfc822Name: PERMITTED_DNS }) }),
        new x509.GeneralSubtree({ base: new x509.GeneralName({ uniformResourceIdentifier: PERMITTED_DNS }) }),
        new x509.GeneralSubtree({ base: new x509.GeneralName({ directoryName: orgName() }) }),
    ]
    const tbs = new x509.TBSCertificate({
        version: x509.Version.v3,
        serialNumber: serial(),
        signature: new x509.AlgorithmIdentifier({ algorithm: OID_ECDSA_SHA256 }),
        issuer: subject,
        subject,
        validity: new x509.Validity({ notBefore: new Date(notBefore), notAfter: new Date(notAfter) }),
        subjectPublicKeyInfo: spki(privateKey),
        extensions: new x509.Extensions([
            ext(x509.id_ce_basicConstraints, true, new x509.BasicConstraints({ cA: true, pathLenConstraint: 0 })),
            ext(x509.id_ce_keyUsage, true, new x509.KeyUsage(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign)),
            ext(x509.id_ce_nameConstraints, true, new x509.NameConstraints({ permittedSubtrees: new x509.GeneralSubtrees(subtrees) })),
            ext(x509.id_ce_extKeyUsage, false, new x509.ExtendedKeyUsage([OID_SERVER_AUTH])),
            ext(x509.id_ce_subjectKeyIdentifier, false, new x509.SubjectKeyIdentifier(keyId(privateKey))),
        ]),
    })
    return {
        certPem: toPem(sign(tbs, privateKey)),
        keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
        notAfter,
    }
}

/** Leaf for the given IPv4 addresses (SAN only, serverAuth, ≤ 397 days). */
export function issueLeaf (ca: { certPem: string, keyPem: string }, ips: string[], now = Date.now()): IssuedCert {
    if (!ips.length) {
        throw new Error('No address to certify')
    }
    const caKey = crypto.createPrivateKey(ca.keyPem)
    const caCert = AsnConvert.parse(new crypto.X509Certificate(ca.certPem).raw, x509.Certificate)
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const caNotAfter = new crypto.X509Certificate(ca.certPem).validTo
    // Total validity (notAfter − notBefore) ≤ 397 days.
    const notBefore = now - HOUR
    const notAfter = Math.min(notBefore + LEAF_DAYS * DAY, Date.parse(caNotAfter))
    const san = new x509.SubjectAlternativeName(ips.map(ip => generalIpAddress(ip)))
    const tbs = new x509.TBSCertificate({
        version: x509.Version.v3,
        serialNumber: serial(),
        signature: new x509.AlgorithmIdentifier({ algorithm: OID_ECDSA_SHA256 }),
        issuer: caCert.tbsCertificate.subject,
        // Informational CN (not a hostname, so no verifier treats it as
        // one); the identity is the SAN alone.
        subject: name('GlanceTerm remote access'),
        validity: new x509.Validity({ notBefore: new Date(notBefore), notAfter: new Date(notAfter) }),
        subjectPublicKeyInfo: spki(privateKey),
        extensions: new x509.Extensions([
            ext(x509.id_ce_basicConstraints, true, new x509.BasicConstraints({ cA: false })),
            ext(x509.id_ce_keyUsage, true, new x509.KeyUsage(x509.KeyUsageFlags.digitalSignature)),
            ext(x509.id_ce_extKeyUsage, false, new x509.ExtendedKeyUsage([OID_SERVER_AUTH])),
            ext(x509.id_ce_subjectAltName, false, san),
            ext(x509.id_ce_subjectKeyIdentifier, false, new x509.SubjectKeyIdentifier(keyId(privateKey))),
            ext(x509.id_ce_authorityKeyIdentifier, false, new x509.AuthorityKeyIdentifier({ keyIdentifier: new x509.KeyIdentifier(keyId(caKey)) })),
        ]),
    })
    return {
        certPem: toPem(sign(tbs, caKey)),
        keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
        notAfter,
    }
}


/** Uppercase colon-separated SHA-256 of the certificate (as browsers show it). */
export function fingerprint (certPem: string): string {
    return new crypto.X509Certificate(certPem).fingerprint256
}

// ─── persistence ──────────────────────────────────────────────────────────

function writeSecret (file: string, data: string, mode: number): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, data, { mode })
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
}

export interface LocalCaFiles {
    certPem: string
    keyPem: string
    certPath: string
    /** Set when an existing CA was replaced automatically (e.g. it predates
     *  the full name constraints) — devices must trust the new one. */
    replacedReason?: string
}

/**
 * The install's CA in `dir` (ca.crt 0644, ca.key 0600), created on first use.
 * `regenerate` replaces it (clients must trust the new one).
 */
export function loadOrCreateCa (dir: string, regenerate = false, now = Date.now()): LocalCaFiles {
    const certPath = path.join(dir, 'ca.crt')
    const keyPath = path.join(dir, 'ca.key')
    let replacedReason: string | undefined = undefined
    if (!regenerate) {
        try {
            const certPem = fs.readFileSync(certPath, 'utf8')
            const keyPem = fs.readFileSync(keyPath, 'utf8')
            const x = new crypto.X509Certificate(certPem)
            const complete = constrainedForms(certPem).length === CONSTRAINED_FORMS.length
            if (x.checkPrivateKey(crypto.createPrivateKey(keyPem)) && Date.parse(x.validTo) > now + 30 * DAY) {
                if (complete) {
                    return { certPem, keyPem, certPath }
                }
                replacedReason = 'The certificate authority was upgraded to stricter name constraints. Install and trust the new CA on each device.'
            } else {
                replacedReason = 'The certificate authority was unusable or about to expire and was replaced. Install and trust the new CA on each device.'
            }
        } catch { /* missing or unusable → create */ }
    }
    const ca = createCa(now)
    writeSecret(keyPath, ca.keyPem, 0o600)
    writeSecret(certPath, ca.certPem, 0o644)
    return { certPem: ca.certPem, keyPem: ca.keyPem, certPath, replacedReason }
}
