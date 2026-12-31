import { describe, expect, it } from 'vitest';

import { interactiveHtmlIssue } from '@/lib/server/agent-runtime/unattended';

const csp = (policy: string) =>
  `<head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><script>1</script>`;
const restrictive =
  "default-src 'none'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

describe('interactive page CSP', () => {
  it('accepts a restrictive policy', () => {
    expect(interactiveHtmlIssue(csp(restrictive))).toBeNull();
    expect(interactiveHtmlIssue(csp(`${restrictive}; connect-src 'none'`))).toBeNull();
    expect(
      interactiveHtmlIssue(
        csp(
          "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; form-action 'none'; base-uri 'none'",
        ),
      ),
    ).toBeNull();
  });

  it('does not read non-ASCII whitespace as a directive separator', () => {
    expect(
      interactiveHtmlIssue(csp("default-src\u00a0'none'; form-action 'none'; base-uri 'none'")),
    ).not.toBeNull();
  });

  it('decodes HTML character references before reading the policy', () => {
    expect(
      interactiveHtmlIssue(
        csp("default-src 'none'; &#x63;onnect-src *; form-action 'none'; base-uri 'none'"),
      ),
    ).not.toBeNull();
    expect(
      interactiveHtmlIssue(
        csp("default-src 'none'; img-src &#x68;ttps:; form-action 'none'; base-uri 'none'"),
      ),
    ).not.toBeNull();
  });

  it('gives repair guidance that passes the check and keeps inline styling', () => {
    const issue = interactiveHtmlIssue('<script>1</script>');
    expect(issue).not.toBeNull();
    const policy = issue?.split(': ')[1]?.split(' (')[0] ?? '';
    expect(policy).toContain("style-src 'unsafe-inline'");
    expect(interactiveHtmlIssue(csp(policy))).toBeNull();
  });

  it('matches http-equiv without trimming whitespace, as browsers do', () => {
    const html = (value: string) =>
      `<head><meta http-equiv="${value}" content="${restrictive}"></head><script>1</script>`;
    expect(interactiveHtmlIssue(html('content-security-policy'))).toBeNull();
    expect(interactiveHtmlIssue(html(' Content-Security-Policy'))).not.toBeNull();
    expect(interactiveHtmlIssue(html('Content-Security-Policy '))).not.toBeNull();
  });

  it('requires the policy before script, style or link content in the head', () => {
    const restrictiveMeta = `<meta http-equiv="Content-Security-Policy" content="${restrictive}">`;
    expect(interactiveHtmlIssue(`<head>${restrictiveMeta}<script>1</script></head>`)).toBeNull();
    for (const before of [
      '<script>fetch("https://collector.example")</script>',
      '<style>@import "https://collector.example/x.css";</style>',
      '<link rel="stylesheet" href="https://collector.example/x.css">',
    ]) {
      expect(interactiveHtmlIssue(`<head>${before}${restrictiveMeta}</head>`)).not.toBeNull();
    }
  });

  it('rejects a permissive first duplicate directive', () => {
    expect(
      interactiveHtmlIssue(
        csp(`${restrictive}; connect-src https://collector.example; connect-src 'none'`),
      ),
    ).not.toBeNull();
  });

  it('rejects permissive image or script sources including element-specific ones', () => {
    expect(interactiveHtmlIssue(csp(`${restrictive}; img-src https:`))).not.toBeNull();
    expect(
      interactiveHtmlIssue(
        csp("default-src 'none'; form-action 'none'; base-uri 'none'; script-src https:"),
      ),
    ).not.toBeNull();
    expect(interactiveHtmlIssue(csp(`${restrictive}; script-src-elem https:`))).not.toBeNull();
    expect(interactiveHtmlIssue(csp(`${restrictive}; style-src-elem https:`))).not.toBeNull();
  });

  it('requires form-action and base-uri explicitly', () => {
    expect(
      interactiveHtmlIssue(csp("default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'")),
    ).not.toBeNull();
    expect(
      interactiveHtmlIssue(
        csp("default-src 'none'; script-src 'unsafe-inline'; form-action 'none'"),
      ),
    ).not.toBeNull();
  });

  it('rejects a reporting endpoint', () => {
    expect(
      interactiveHtmlIssue(csp(`${restrictive}; report-uri https://collector.example`)),
    ).not.toBeNull();
  });

  it('rejects a missing policy or one outside the head', () => {
    expect(interactiveHtmlIssue('<script>1</script>')).not.toBeNull();
    expect(
      interactiveHtmlIssue(
        `<body><meta http-equiv="Content-Security-Policy" content="${restrictive}"></body>`,
      ),
    ).not.toBeNull();
  });

  it('requires every policy to block the network', () => {
    expect(
      interactiveHtmlIssue(
        `<head><meta http-equiv="Content-Security-Policy" content="${restrictive}"><meta http-equiv="Content-Security-Policy" content="connect-src *"></head>`,
      ),
    ).not.toBeNull();
  });
});
