import { getBasePath } from '../lib/siteMetadata';

/**
 * Client-side redirect for a retired page in the static export (no server
 * redirects on GitHub Pages). The inline script runs while the HTML parses and
 * keeps the query string and hash, so UTM-tagged links stay attributed; the
 * meta refresh covers visitors without JavaScript. Pair it with `noindex: true`
 * and `canonical` in the page's frontmatter.
 */
export function RedirectTo({ href }: { href: string }) {
  const target = `${getBasePath()}${href}`;
  return (
    <>
      <script
        // biome-ignore lint/security/noDangerouslySetInnerHtml: static, build-time target; no user input.
        dangerouslySetInnerHTML={{
          __html: `location.replace(${JSON.stringify(target)}+location.search+location.hash);`,
        }}
      />
      <noscript>
        <meta httpEquiv="refresh" content={`0; url=${target}`} />
      </noscript>
      <p>
        This page has moved to <a href={target}>{target}</a>.
      </p>
    </>
  );
}
