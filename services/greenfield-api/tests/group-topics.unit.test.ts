import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'

import {
  GROUP_TOPICS_MAX, parseTopicId, requireTopicsEnabled, topicAllowsPush, topicIcon,
  topicName, topicNotifyLevel,
} from '../src/domains/messaging/topic-policy.js'

/**
 * Find 503 rules that need no database. The membership, routing, unread and
 * push behaviour is database work and is not claimed as proven by these.
 */
describe('group topic names', () => {
  it('trims and collapses whitespace', () => {
    expect(topicName('  Match   day ')).toBe('Match day')
  })

  it('reserves General for the un-topiced stream, whatever the case', () => {
    for (const name of ['General', 'general', ' GENERAL ']) {
      expect(() => topicName(name)).toThrow(/already the name/)
    }
  })

  it('refuses empty, over-long and non-string names', () => {
    for (const name of ['', '   ', 'x'.repeat(65), 7, null, undefined]) {
      expect(() => topicName(name)).toThrow()
    }
    expect(topicName('x'.repeat(64))).toHaveLength(64)
  })
})

describe('group topic icons and ids', () => {
  it('treats absent and empty icons as none', () => {
    expect(topicIcon(undefined)).toBeNull()
    expect(topicIcon(null)).toBeNull()
    expect(topicIcon('')).toBeNull()
    expect(topicIcon(' ⚽ ')).toBe('⚽')
    expect(() => topicIcon('x'.repeat(17))).toThrow()
  })

  it('treats a whitespace-only icon as none, never the empty string', () => {
    // The database icon check is 1-16 characters: an empty string here was
    // an unmapped 23514 and a 500, where clearing the icon is the intent.
    for (const icon of ['   ', '\t', '\n', ' \t\n ']) {
      expect(topicIcon(icon)).toBeNull()
    }
    expect(topicIcon('x'.repeat(16))).toHaveLength(16)
    expect(() => topicIcon(7)).toThrow()
  })

  it('reads an absent topic id as General and refuses a malformed one', () => {
    expect(parseTopicId(undefined)).toBeNull()
    expect(parseTopicId(null)).toBeNull()
    expect(parseTopicId('')).toBeNull()
    expect(parseTopicId('abc')).toBe('abc')
    expect(() => parseTopicId(7)).toThrow()
    expect(() => parseTopicId('x'.repeat(65))).toThrow()
  })
})

describe('per-topic notifications', () => {
  it('keeps no-choice distinct from choosing the group level', () => {
    expect(topicNotifyLevel(null)).toBeNull()
    expect(topicNotifyLevel('none')).toBe('none')
    expect(() => topicNotifyLevel('quiet')).toThrow()
    expect(() => topicNotifyLevel(undefined)).toThrow()
  })

  it('follows the group only where the topic has no choice', () => {
    expect(topicAllowsPush('all', null, false, true)).toBe(true)
    expect(topicAllowsPush('none', null, true, true)).toBe(false)
    expect(topicAllowsPush('mentions', undefined, false, true)).toBe(false)
    expect(topicAllowsPush('mentions', undefined, true, true)).toBe(true)
  })

  it('lets one topic be quieter or louder than its group', () => {
    expect(topicAllowsPush('all', 'none', true, true)).toBe(false)
    expect(topicAllowsPush('all', 'mentions', false, true)).toBe(false)
    expect(topicAllowsPush('none', 'all', false, true)).toBe(true)
    expect(topicAllowsPush('none', 'mentions', true, true)).toBe(true)
  })

  it('on, off, on: the group alone governs while off and the choice returns', () => {
    // A General choice of none in a loud group. Off must not keep the
    // whole group silenced, and on again must restore the choice exactly,
    // because turning topics off preserves state rather than clearing it.
    const quietGeneral = 'none' as const
    expect(topicAllowsPush('all', quietGeneral, true, true)).toBe(false)
    expect(topicAllowsPush('all', quietGeneral, false, false)).toBe(true)
    expect(topicAllowsPush('all', quietGeneral, true, false)).toBe(true)
    expect(topicAllowsPush('all', quietGeneral, true, true)).toBe(false)
    // The inverse: a loud topic in a quiet group goes quiet with the group
    // while topics are off, mention or not, then is loud again.
    expect(topicAllowsPush('none', 'all', false, true)).toBe(true)
    expect(topicAllowsPush('none', 'all', false, false)).toBe(false)
    expect(topicAllowsPush('none', 'all', true, false)).toBe(false)
    expect(topicAllowsPush('none', 'all', false, true)).toBe(true)
    // And a mentions-only group is mentions-only while off, whatever the
    // stored topic choice says.
    expect(topicAllowsPush('mentions', 'all', false, false)).toBe(false)
    expect(topicAllowsPush('mentions', 'none', true, false)).toBe(true)
  })

  it('refuses topic-state writes while topics are off', () => {
    // The one gate create, update, markRead and setNotificationLevel all
    // pass: off preserves stored state inactive, it accepts no new state.
    expect(() => requireTopicsEnabled(true)).not.toThrow()
    expect(() => requireTopicsEnabled(false)).toThrow(/not turned on/)
    try {
      requireTopicsEnabled(false)
      throw new Error('expected a refusal')
    } catch (error: any) {
      expect(error.code).toBe('CONFLICT')
    }
  })
})

describe('group topics migration', () => {
  const up = readFileSync(new URL('../migrations/209_group_topics.sql', import.meta.url), 'utf8')
  const down = readFileSync(new URL('../migrations/209_group_topics.down.sql', import.meta.url), 'utf8')

  it('advances one migration and restores the previous version on rollback', () => {
    expect(up).toContain("('schema_version', '209')")
    expect(down).toContain("('schema_version', '208')")
    expect(GROUP_TOPICS_MAX).toBe(50)
  })

  it('makes another group topic and an encrypted group impossible', () => {
    expect(up).toContain('FOREIGN KEY (conversation_id, topic_id)')
    expect(up).toContain("kind = 'group' AND encryption = 'plaintext'")
    expect(up).toContain("lower(name) <> 'general'")
  })

  it('rolls back without deleting messages', () => {
    expect(down).not.toContain('DELETE FROM greenfield_conversation_messages')
    expect(down).toContain('DROP COLUMN IF EXISTS topic_id')
  })
})
