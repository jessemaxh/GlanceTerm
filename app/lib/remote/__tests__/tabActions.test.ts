import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { TabCreationGuard, validateCwd } from '../tabActions'

let dir = ''
let home = ''
beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cwd-')))
    home = path.join(dir, 'home')
    fs.mkdirSync(home)
    fs.mkdirSync(path.join(dir, 'proj'))
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x')
    fs.symlinkSync(path.join(dir, 'proj'), path.join(dir, 'link-to-dir'))
    fs.symlinkSync(path.join(dir, 'file.txt'), path.join(dir, 'link-to-file'))
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'dangling'))
})
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe('validateCwd', () => {
    it('accepts an existing absolute directory (realpath)', () => {
        expect(validateCwd(path.join(dir, 'proj'), home)).toEqual({ cwd: path.join(dir, 'proj'), fellBack: null })
        expect(validateCwd(path.join(dir, 'proj') + '/', home).cwd).toBe(path.join(dir, 'proj'))
    })

    it('no path → home, without a complaint', () => {
        for (const v of [null, undefined, '']) {
            expect(validateCwd(v, home)).toEqual({ cwd: home, fellBack: null })
        }
    })

    it('relative, missing, file, traversal, NUL, non-string → home with a reason', () => {
        const cases: [unknown, RegExp][] = [
            ['proj', /absolute/],
            ['./proj', /absolute/],
            [path.join(dir, 'missing'), /does not exist/],
            [path.join(dir, 'file.txt'), /not a directory/],
            [`${dir}/proj/../proj`, /\.\./],
            [`${dir}/../${path.basename(dir)}/proj`, /\.\./],
            [`${dir}/proj\0`, /invalid/],
            [42, /invalid/],
            ['/' + 'a'.repeat(5000), /invalid/],
        ]
        for (const [input, why] of cases) {
            const r = validateCwd(input, home)
            expect(r.cwd).toBe(home)
            expect(r.fellBack).toMatch(why)
        }
    })

    it('symlinks: to a directory → its real path; to a file or dangling → home', () => {
        expect(validateCwd(path.join(dir, 'link-to-dir'), home)).toEqual({ cwd: path.join(dir, 'proj'), fellBack: null })
        expect(validateCwd(path.join(dir, 'link-to-file'), home)).toMatchObject({ cwd: home, fellBack: 'not a directory' })
        expect(validateCwd(path.join(dir, 'dangling'), home)).toMatchObject({ cwd: home, fellBack: 'directory does not exist' })
    })
})

describe('TabCreationGuard', () => {
    it('one new tab per second per device', () => {
        let t = 0
        const g = new TabCreationGuard(20, 1000, () => t)
        expect(g.check('a')).toBeNull()
        expect(g.check('a')).toMatch(/Too fast/)
        expect(g.check('b')).toBeNull()
        t = 1000
        expect(g.check('a')).toBeNull()
    })

    it('caps tabs created remotely until someone types on the Mac', () => {
        let t = 0
        const g = new TabCreationGuard(3, 1000, () => t)
        for (let i = 0; i < 3; i++) {
            t += 1000
            expect(g.check('a')).toBeNull()
            g.created()
        }
        t += 1000
        expect(g.check('a')).toMatch(/without anyone using the Mac/)
        expect(g.check('b')).toMatch(/without anyone using the Mac/)
        g.localInput()
        expect(g.check('b')).toBeNull()
    })

    it('a refused or failed request does not count towards the cap', () => {
        let t = 0
        const g = new TabCreationGuard(1, 1000, () => t)
        expect(g.check('a')).toBeNull() // allowed, but creation failed → no created()
        t += 1000
        expect(g.check('a')).toBeNull()
    })
})
