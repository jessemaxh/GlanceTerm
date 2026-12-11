import * as crypto from 'crypto'
import * as fs from 'fs'
import * as https from 'https'
import * as os from 'os'
import * as path from 'path'
import * as tls from 'tls'
import { AsnConvert } from '@peculiar/asn1-schema'
import * as x509 from '@peculiar/asn1-x509'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { execFileSync, spawnSync } from 'child_process'
import { CONSTRAINED_FORMS, constrainedForms, createCa, fingerprint, issueLeaf, LEAF_DAYS, loadOrCreateCa } from '../localCa'

const DAY = 24 * 3600_000

function ext (pem: string, oid: string): x509.Extension | undefined {
    const cert = AsnConvert.parse(new crypto.X509Certificate(pem).raw, x509.Certificate)
    return cert.tbsCertificate.extensions?.find(e => e.extnID === oid)
}

function ipFromConstraint (g: x509.GeneralName): string {
    // Re-serialize and read the raw [7] octets: address + mask.
    const der = Buffer.from(AsnConvert.serialize(g))
    const bytes = der.subarray(2)
    if (bytes.length === 8) {
        const mask = [...bytes.subarray(4)].reduce((n, b) => n + b.toString(2).split('').filter(c => c === '1').length, 0)
        return `${[...bytes.subarray(0, 4)].join('.')}/${mask}`
    }
    return `v6:${bytes.toString('hex')}`
}

let dir = ''
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ca-'))
})
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe('local CA', () => {
    it('is a critical, name-constrained CA limited to private IPv4', () => {
        const ca = createCa()
        const x = new crypto.X509Certificate(ca.certPem)
        expect(x.ca).toBe(true)
        expect(x.checkPrivateKey(crypto.createPrivateKey(ca.keyPem))).toBe(true)
        expect(x.verify(x.publicKey)).toBe(true) // self-signed
        const nc = ext(ca.certPem, x509.id_ce_nameConstraints)!
        expect(nc.critical).toBe(true)
        const parsed = AsnConvert.parse(nc.extnValue.buffer, x509.NameConstraints)
        expect(parsed.excludedSubtrees).toBeUndefined()
        const permitted = parsed.permittedSubtrees!.map(t => t.base)
        const ips = permitted.filter(g => g.iPAddress !== undefined).map(ipFromConstraint)
        expect(ips).toEqual(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'v6:01000000000000000000000000000000ffffffffffffffff0000000000000000'])
        // DNS, email and URI names confined to the reserved .invalid TLD;
        // directory names to O=GlanceTerm.
        expect(permitted.filter(g => g.dNSName !== undefined).map(g => g.dNSName)).toEqual(['invalid'])
        expect(permitted.filter(g => g.rfc822Name !== undefined).map(g => g.rfc822Name)).toEqual(['invalid'])
        expect(permitted.filter(g => g.uniformResourceIdentifier !== undefined).map(g => g.uniformResourceIdentifier)).toEqual(['invalid'])
        const dirs = permitted.filter(g => g.directoryName !== undefined)
        expect(dirs).toHaveLength(1)
        expect(new crypto.X509Certificate(ca.certPem).subject.split('\n')[0]).toBe('O=GlanceTerm')
        // Every GeneralName form a verifier matches is constrained.
        expect(constrainedForms(ca.certPem)).toEqual([...CONSTRAINED_FORMS])
        const bc = AsnConvert.parse(ext(ca.certPem, x509.id_ce_basicConstraints)!.extnValue.buffer, x509.BasicConstraints)
        expect(bc.cA).toBe(true)
        expect(bc.pathLenConstraint).toBe(0)
    })

    it('issues a SAN-only serverAuth leaf ≤ 397 days, ECDSA P-256 + SHA-256, matching its key', () => {
        const now = Date.UTC(2027, 0, 1)
        const ca = createCa(now)
        const leaf = issueLeaf(ca, ['192.168.1.20', '100.101.102.103'], now)
        const x = new crypto.X509Certificate(leaf.certPem)
        expect(x.ca).toBe(false)
        expect(x.subjectAltName).toBe('IP Address:192.168.1.20, IP Address:100.101.102.103')
        expect(x.checkPrivateKey(crypto.createPrivateKey(leaf.keyPem))).toBe(true)
        expect(x.verify(new crypto.X509Certificate(ca.certPem).publicKey)).toBe(true)
        expect(x.checkIssued(new crypto.X509Certificate(ca.certPem))).toBe(true)
        const span = Date.parse(x.validTo) - Date.parse(x.validFrom)
        expect(span).toBeLessThanOrEqual(LEAF_DAYS * DAY)
        expect(span).toBeGreaterThan(390 * DAY)
        expect(x.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
        const eku = AsnConvert.parse(ext(leaf.certPem, x509.id_ce_extKeyUsage)!.extnValue.buffer, x509.ExtendedKeyUsage)
        expect([...eku]).toEqual(['1.3.6.1.5.5.7.3.1'])
        const cert = AsnConvert.parse(x.raw, x509.Certificate)
        expect(cert.signatureAlgorithm.algorithm).toBe('1.2.840.10045.4.3.2')
        expect(() => issueLeaf(ca, [])).toThrow()
        expect(() => issueLeaf(ca, ['mini.local'])).toThrow()
    })

    it('an older CA without the full name constraints is replaced automatically, with a notice', () => {
        // Simulate the previous CA: only iPAddress + dNSName constrained.
        const old = createCa()
        const oldDir = path.join(dir, 'old')
        fs.mkdirSync(oldDir)
        const legacyPem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '365',
            '-subj', '/O=GlanceTerm/CN=GlanceTerm Local CA old', '-keyout', path.join(oldDir, 'ca.key'),
            '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
            '-addext', 'nameConstraints=critical,permitted;IP:192.168.0.0/255.255.0.0,permitted;DNS:invalid'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        fs.writeFileSync(path.join(oldDir, 'ca.crt'), legacyPem)
        expect(constrainedForms(legacyPem)).toEqual(['dNSName', 'iPAddress'])
        const next = loadOrCreateCa(oldDir)
        expect(next.replacedReason).toMatch(/re|new CA/i)
        expect(fingerprint(next.certPem)).not.toBe(fingerprint(legacyPem))
        expect(constrainedForms(next.certPem)).toEqual([...CONSTRAINED_FORMS])
        // …and is kept from then on.
        expect(loadOrCreateCa(oldDir).replacedReason).toBeUndefined()
        expect(old).toBeTruthy()
    })

    it('macOS trust evaluation: our leaf passes SSL; rogue S/MIME, EAP, code-signing and DNS leaves from the same CA key are refused', (t) => {
        if (process.platform !== 'darwin' || spawnSync('security', ['help']).error) {
            t.skip()
            return
        }
        const ca = createCa()
        fs.writeFileSync(path.join(dir, 'ca.crt'), ca.certPem)
        fs.writeFileSync(path.join(dir, 'ca.key'), ca.keyPem)
        fs.writeFileSync(path.join(dir, 'ok.crt'), issueLeaf(ca, ['192.168.1.20']).certPem)
        const rogue = (name: string, subj: string, extText: string) => {
            const key = path.join(dir, `${name}.key`)
            const csr = path.join(dir, `${name}.csr`)
            const extf = path.join(dir, `${name}.ext`)
            fs.writeFileSync(extf, extText)
            execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', subj, '-keyout', key, '-out', csr], { stdio: 'ignore' })
            execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', path.join(dir, 'ca.crt'), '-CAkey', path.join(dir, 'ca.key'), '-CAcreateserial', '-days', '30', '-sha256', '-extfile', extf, '-out', path.join(dir, `${name}.crt`)], { stdio: 'ignore' })
            return path.join(dir, `${name}.crt`)
        }
        const verify = (cert: string, policy: string, extra: string[] = []) =>
            spawnSync('security', ['verify-cert', '-c', cert, '-r', path.join(dir, 'ca.crt'), '-p', policy, ...extra], { encoding: 'utf8' }).status
        expect(verify(path.join(dir, 'ok.crt'), 'ssl', ['-s', '192.168.1.20'])).toBe(0)
        const ku = 'keyUsage=critical,digitalSignature,keyEncipherment\n'
        expect(verify(rogue('email', '/CN=Alice', `subjectAltName=email:ceo@apple.com\nextendedKeyUsage=emailProtection\n${ku}`), 'smime')).not.toBe(0)
        expect(verify(rogue('emailcn', '/CN=Alice/emailAddress=ceo@apple.com', `extendedKeyUsage=emailProtection\n${ku}`), 'smime')).not.toBe(0)
        expect(verify(rogue('eap', '/CN=radius.corp.example', `extendedKeyUsage=serverAuth\n${ku}`), 'eap')).not.toBe(0)
        expect(verify(rogue('code', '/CN=Apple Inc.', `extendedKeyUsage=codeSigning\n${ku}`), 'codeSign')).not.toBe(0)
        expect(verify(rogue('dns', '/CN=www.google.com', `subjectAltName=DNS:www.google.com
extendedKeyUsage=serverAuth\n${ku}`), 'ssl', ['-s', 'www.google.com'])).not.toBe(0)
    })

    it('persists the CA (key 0600) and reuses it; regenerate replaces it', () => {
        const a = loadOrCreateCa(dir)
        expect(fs.statSync(path.join(dir, 'ca.key')).mode & 0o777).toBe(0o600)
        const b = loadOrCreateCa(dir)
        expect(fingerprint(b.certPem)).toBe(fingerprint(a.certPem))
        const c = loadOrCreateCa(dir, true)
        expect(fingerprint(c.certPem)).not.toBe(fingerprint(a.certPem))
        expect(fingerprint(a.certPem)).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    })
})

describe('TLS with the local CA', () => {
    async function serve (leaf: { certPem: string, keyPem: string }): Promise<{ port: number, close: () => Promise<void> }> {
        const server = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (_q, r) => r.end('ok'))
        await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
        return { port: (server.address() as any).port, close: () => new Promise(r => { server.close(() => r()); server.closeAllConnections() }) }
    }

    function get (port: number, opts: https.RequestOptions): Promise<string> {
        return new Promise((resolve, reject) => {
            const req = https.request({ host: '127.0.0.1', port, path: '/', agent: false, ...opts }, res => {
                let b = ''
                res.on('data', d => { b += d })
                res.on('end', () => resolve(b))
            })
            req.on('error', reject)
            req.end()
        })
    }

    it('a client that trusts only our CA connects; one without it is rejected; a leaf outside the constraints is rejected', async () => {
        const ca = createCa()
        // Served on loopback; identity checked as the LAN address in the SAN.
        const leaf = issueLeaf(ca, ['10.255.255.1'])
        const s = await serve(leaf)
        try {
            const check = (_h: string, cert: tls.PeerCertificate) => tls.checkServerIdentity('10.255.255.1', cert)
            expect(await get(s.port, { ca: ca.certPem, checkServerIdentity: check })).toBe('ok')
            // Default trust store only → normal verification fails.
            await expect(get(s.port, { checkServerIdentity: check })).rejects.toThrow(/self[- ]signed|unable to (get|verify)/i)
            // Wrong identity → rejected.
            await expect(get(s.port, { ca: ca.certPem })).rejects.toThrow(/IP: 127\.0\.0\.1 is not in the cert's list|not in the cert/i)
        } finally {
            await s.close()
        }
        // A leaf for a public IP — even signed by the real CA key — violates
        // the name constraints and is refused by the TLS library.
        const rogue = issueLeaf(ca, ['8.8.8.8'])
        const r = await serve(rogue)
        try {
            await expect(get(r.port, { ca: ca.certPem, checkServerIdentity: () => undefined })).rejects.toThrow(/subtree|name constraint/i)
        } finally {
            await r.close()
        }
    })
})
