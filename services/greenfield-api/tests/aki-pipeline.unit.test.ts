import {describe, expect, it} from 'vitest'
import {decomposeStatement, splitStatements} from '../src/intelligence/knowledge/pipeline.js'

describe('splitStatements', () => {
  it('splits on sentence boundaries and newlines, trims, and dedupes case-insensitively', () => {
    expect(splitStatements('The sky is blue. Water is wet.\nThe sky is blue.  Fire is hot!')).toEqual([
      'The sky is blue.',
      'Water is wet.',
      'Fire is hot!',
    ])
  })

  it('drops empty fragments', () => {
    expect(splitStatements('  \n\nOne claim stands. ')).toEqual(['One claim stands.'])
  })
})

describe('decomposeStatement', () => {
  it('splits subject and value around a copula', () => {
    expect(decomposeStatement('The sky is blue.')).toEqual({
      statement: 'The sky is blue.',
      subject: 'The sky',
      predicate: 'is',
      value: 'blue',
      polarity: 'affirm',
    })
  })

  it('keeps negation in polarity instead of the value', () => {
    expect(decomposeStatement('The door is not open.')).toEqual({
      statement: 'The door is not open.',
      subject: 'The door',
      predicate: 'is',
      value: 'open',
      polarity: 'deny',
    })
    expect(decomposeStatement("The system can't write files.")).toMatchObject({predicate: 'can', polarity: 'deny', value: 'write files'})
  })

  it('uses the earliest marker when several appear', () => {
    expect(decomposeStatement('The report has errors and the build is broken.')).toMatchObject({
      subject: 'The report',
      predicate: 'has',
      value: 'errors and the build is broken',
    })
  })

  it('falls back to a states predicate when no marker exists', () => {
    expect(decomposeStatement('Birds migrate south.')).toEqual({
      statement: 'Birds migrate south.',
      subject: 'Birds migrate south',
      predicate: 'states',
      value: 'Birds migrate south',
      polarity: 'affirm',
    })
  })

  it('skips fragments and over-long subjects honestly', () => {
    expect(decomposeStatement('Yes.')).toEqual({statement: 'Yes.', skipped: 'STATEMENT_TOO_SHORT'})
    const long = `${'Word '.repeat(60)}is blue.`
    expect(decomposeStatement(long)).toEqual({statement: long, skipped: 'SUBJECT_TOO_LONG'})
  })
})
