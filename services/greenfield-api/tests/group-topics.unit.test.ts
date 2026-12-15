import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'

import {
  GROUP_TOPICS_MAX, parseTopicId, topicAllowsPush, topicIcon, topicName, topicNotifyLevel,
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
    expect(topicAllowsPush('all', null, false)).toBe(true)
    expect(topicAllowsPush('none', null, true)).toBe(false)
    expect(topicAllowsPush('mentions', undefined, false)).toBe(false)
    expect(topicAllowsPush('mentions', undefined, true)).toBe(true)
  })

  it('lets one topic be quieter or louder than its group', () => {
    expect(topicAllowsPush('all', 'none', true)).toBe(false)
    expect(topicAllowsPush('all', 'mentions', false)).toBe(false)
    expect(topicAllowsPush('none', 'all', false)).toBe(true)
    expect(topicAllowsPush('none', 'mentions', true)).toBe(true)
  })
})

describe('group topics migration', () => {
  const up = readFileSync(new URL('../migrations/188_group_topics.sql', import.meta.url), 'utf8')
  const down = readFileSync(new URL('../migrations/188_group_topics.down.sql', import.meta.url), 'utf8')

  it('is provisional and says why, without depending on the fenced slice', () => {
    expect(up).toContain('PROVISIONAL')
    expect(up).toContain('PR 493')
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
