import {sql} from 'kysely'

/**
 * Public discovery surfaces never show test accounts. Search already
 * excluded them (`domains/search/repository.ts`); Reels, the Explore grid
 * and Discover media did not, so fixture reels were real reels to a person
 * opening the app.
 *
 * The predicate belongs in the candidate SQL, before LIMIT and cursors, so
 * a test author's post never occupies a page slot and a page boundary can
 * neither skip nor repeat a real post. It is a NOT EXISTS on the author's
 * account: an author actor with no account row (or no account at all) is
 * not a test account and stays visible, exactly as in search.
 *
 * `authorActorColumn` is a literal column reference from the calling query
 * (`p.author_actor_id`, `posts.author_actor_id`), never user input.
 */
export function authorIsNotTestAccount(authorActorColumn: 'p.author_actor_id' | 'posts.author_actor_id') {
  return sql<boolean>`NOT EXISTS (
    SELECT 1
    FROM actors AS test_author
    INNER JOIN greenfield_accounts AS test_account
      ON test_account.account_id = test_author.account_id
    WHERE test_author.id = ${sql.ref(authorActorColumn)}
      AND test_account.is_test_account
  )`
}
