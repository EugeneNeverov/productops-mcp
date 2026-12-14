import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { CHECK_LABELS, errorText, plain, statusAppearance } from './model';

/** Project page: the active sprint's health checks and possible blockers, computed by code. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- resolver payloads are plain JSON
type Json = any;

function App() {
  const [report, setReport] = useState<Json>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke('getSprintReport').then((res: Json) => {
      if (res?.ok) setReport(res.data);
      else setError(errorText(res?.error));
    });
  }, []);

  if (error) {
    return (
      <SectionMessage appearance="warning" title="No sprint report">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (!report) return <Spinner label="Reading the sprint" />;

  const h = report.health.data;
  const blockers: Json[] = report.blockers.data.blockers;
  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading size="medium">{plain(h.sprint.name)}</Heading>
        <Inline space="space.100" alignBlock="center">
          <Lozenge
            appearance={h.healthScore >= 80 ? 'success' : h.healthScore >= 60 ? 'moved' : 'removed'}
            isBold
          >
            {`Health ${h.healthScore}/100`}
          </Lozenge>
          <Text>{`${h.elapsedPct}% of time elapsed · ${h.metrics.completionPct}% completed`}</Text>
        </Inline>
        <Text>{h.scoring}</Text>
      </Stack>

      <DynamicTable
        caption="Checks"
        head={{
          cells: [
            { key: 'check', content: 'Check' },
            { key: 'status', content: 'Status' },
            { key: 'value', content: 'Value' },
            { key: 'thresholds', content: 'Warn / risk at' },
            { key: 'issues', content: 'Issues' },
          ],
        }}
        rows={h.checks.map((c: Json) => ({
          key: c.id,
          cells: [
            { key: 'check', content: CHECK_LABELS[c.id] ?? c.id },
            { key: 'status', content: <Lozenge appearance={statusAppearance(c.status)}>{c.status}</Lozenge> },
            { key: 'value', content: c.value === null ? 'n/a' : String(c.value) },
            { key: 'thresholds', content: `${c.threshold.warn} / ${c.threshold.risk}` },
            {
              key: 'issues',
              content: (
                <Inline space="space.050" shouldWrap>
                  {c.evidence.map((e: Json) => (
                    <Link key={e.key} href={e.url}>
                      {e.key}
                    </Link>
                  ))}
                </Inline>
              ),
            },
          ],
        }))}
      />

      <DynamicTable
        caption="Possible blockers"
        emptyView={<Text>No issue in this sprint looks blocked.</Text>}
        head={{
          cells: [
            { key: 'issue', content: 'Issue' },
            { key: 'severity', content: 'Severity' },
            { key: 'signals', content: 'Signals' },
          ],
        }}
        rows={blockers.map((b: Json) => ({
          key: b.key,
          cells: [
            { key: 'issue', content: <Link href={b.url}>{`${b.key} ${plain(b.summary)}`}</Link> },
            {
              key: 'severity',
              content: (
                <Lozenge appearance={b.severity === 'high' ? 'removed' : 'moved'}>{b.severity}</Lozenge>
              ),
            },
            { key: 'signals', content: b.signals.join(', ') },
          ],
        }))}
      />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
