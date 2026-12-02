// Fork-local: ops/stage2-prepass.mjs — zero-token dedup and hard-blocker quotes
// before stage 2 reads any JD. Pure functions only; no network, no live data.
// Fixtures are shaped after real stage-2 cases (data/discard.log, 2026-09..11).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pendingRows, inputRows, postingIds, noteIds, isStrongId, indexTrackerIds, trackerMatches,
  batchMatches, indexDiscardLog, discardMatch, blockerQuotes, prepass, formatText,
} from '../ops/stage2-prepass.mjs';

const row = (num, company, role, status, url, notes = '', date = '2026-10-01') =>
  ({ num, company, role, status, url, notes, date, score: '', pdf: '', report: '' });

const TRACKER = [
  row(9391, 'ByteDance', 'Research Scientist Graduate (Seed Model-Alignment&Preparedness) - 2027 Start', 'Applied',
    'https://joinbytedance.com/search/7698902624003229957'),
  row(9053, 'Meta', 'Security Engineer, Applied AI', 'Rejected', 'https://www.linkedin.com/jobs/view/4300000001',
    'job_id 4263630903853943'),
  row(9765, 'Flexport', 'Security Engineer, Product Security', 'Discarded', 'https://www.linkedin.com/jobs/view/4480000000'),
  // Three ADP jobs on one board share the board's cid UUID.
  row(9254, 'ThreatLocker', 'Cyber Threat Intelligence Research Analyst', 'Discarded',
    'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=54b7f0b8-4b67-424c-8dea-c0dd2eff54ca&jobId=10676'),
  row(9255, 'ThreatLocker', 'Detection Engineer', 'Discarded',
    'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=54b7f0b8-4b67-424c-8dea-c0dd2eff54ca&jobId=10675'),
  // A note that names a sibling req is not this row's own req.
  row(9495, 'NVIDIA', 'Senior Research Scientist - AI Security', 'Rejected',
    'https://nvidia.wd5.myworkdayjobs.com/x/job/US-WA-Seattle/Senior-Research-Scientist---AI-Security_JR2028502',
    'sibling of #9406 JR2028085, same title'),
];

test('pending rows: [ ] by default, [!] with includeHeld, hold reason cut from the title', () => {
  const text = [
    '## Pending',
    '- [ ] https://a.example/jobs/1 | A | Role One | note: jd: local:jds/stage1/a.md',
    '- [!] https://b.example/jobs/2 | B | Role Two — JD unavailable: login wall',
    '- [x] https://c.example/jobs/3 | C | Done',
    '## Processed',
    '- [ ] https://d.example/jobs/4 | D | Not pending',
  ].join('\n');
  assert.deepEqual(pendingRows(text).map((r) => [r.url, r.jdPath]), [['https://a.example/jobs/1', 'jds/stage1/a.md']]);
  const held = pendingRows(text, { includeHeld: true });
  assert.equal(held.length, 2);
  assert.equal(held[1].title, 'Role Two');
  assert.equal(held[1].line, 3);
  assert.equal(inputRows('https://x.example/1 | X | T\nnot a row\n- [ ] https://y.example/2 | Y | U').length, 2);
});

test('posting IDs: path IDs and posting-named params, not board params', () => {
  assert.deepEqual([...postingIds('https://jobs.bytedance.com/experienced/position/7698902624003229957/detail')], ['7698902624003229957']);
  assert.deepEqual([...postingIds(TRACKER[3].url)], []); // jobId 10676 is too short, cid is a board id
  assert.ok(postingIds('https://x.wd5.myworkdayjobs.com/s/job/US/Engineer_JR2029912-1').has('JR2029912'));
  assert.ok(postingIds('https://boards.greenhouse.io/x/jobs/8375179?gh_jid=8375179').has('8375179'));
  assert.ok(isStrongId('7698902624003229957') && !isStrongId('8375179') && !isStrongId('JR2029912'));
  assert.deepEqual([...noteIds('req JR2028085; job_id 1576164386800549; 2026-11-24')], ['1576164386800549']);
});

test('tracker: same posting id on another host is a DUP (ByteDance 2026-11-24)', () => {
  const m = trackerMatches({ url: 'https://jobs.bytedance.com/experienced/position/7698902624003229957/detail', company: 'ByteDance (Seed)', title: 'x' }, TRACKER);
  assert.equal(m[0].level, 'DUP');
  assert.equal(m[0].num, 9391);
});

test('tracker: a strong id quoted in Notes is a DUP (Meta 2026-11-30)', () => {
  const m = trackerMatches({ url: 'https://www.metacareers.com/profile/job_details/4263630903853943', company: 'Meta', title: 'Security Engineer, Applied AI' }, TRACKER);
  assert.equal(m[0].level, 'DUP');
  assert.equal(m[0].num, 9053);
});

test('tracker: same company and title is LIKELY, not DUP (Flexport 2026-11-24)', () => {
  const m = trackerMatches({ url: 'https://job-boards.greenhouse.io/flexport/jobs/8375179', company: 'Flexport', title: 'Security Engineer, Product Security' }, TRACKER);
  assert.equal(m[0].level, 'LIKELY');
  assert.equal(m[0].num, 9765);
});

test('tracker: a board id shared by different jobs and a sibling req in Notes never match', () => {
  const byId = indexTrackerIds(TRACKER);
  assert.equal(byId.has('54b7f0b8-4b67-424c-8dea-c0dd2eff54ca'), false);
  const adp = trackerMatches({ url: 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=54b7f0b8-4b67-424c-8dea-c0dd2eff54ca&jobId=10671', company: 'ThreatLocker', title: 'Senior Kernel Software Developer' }, TRACKER);
  assert.equal(adp.filter((x) => x.level === 'DUP').length, 0);
  const sib = trackerMatches({ url: 'https://nvidia.wd5.myworkdayjobs.com/x/job/US/Senior-Research-Scientist_JR2028085', company: 'NVIDIA', title: 'Principal Research Scientist' }, TRACKER);
  assert.equal(sib.filter((x) => x.level === 'DUP').length, 0);
});

test('batch: a later row repeating an earlier one (url, posting id, same title)', () => {
  const rows = [
    { line: 1, url: 'https://jobs.bytedance.com/experienced/position/7698902624003229957/detail', company: 'ByteDance', title: 'RS' },
    { line: 2, url: 'https://joinbytedance.com/search/7698902624003229957', company: 'TikTok', title: 'RS Graduate' },
    { line: 3, url: 'https://www.linkedin.com/jobs/view/4407636757', company: 'Acme', title: 'Penetration Tester' },
    { line: 4, url: 'https://acme.example/careers/pt', company: 'Acme', title: 'Penetration Tester' },
    { line: 5, url: 'https://other.example/1', company: 'Other', title: 'Penetration Tester' },
  ];
  const m = batchMatches(rows);
  assert.equal(m.get(rows[1]).reason, 'posting-id');
  assert.equal(m.get(rows[3]).level, 'LIKELY');
  assert.equal(m.has(rows[0]) || m.has(rows[2]) || m.has(rows[4]), false);
});

test('discard.log: a re-listing of a triaged-out posting is SEEN (Qualcomm 2026-10)', () => {
  const log = [
    '2026-10-02T00:00:00Z\thttps://careers.qualcomm.com/careers/job/446715287997-software-security-engineer\ttriage FAIL (pct 35)',
    '2026-10-06T00:00:00Z\tjob-7\thttps://www.linkedin.com/jobs/view/4407636757\thard blocker: no sponsorship now or future',
  ].join('\n');
  const idx = indexDiscardLog(log);
  const seen = discardMatch({ url: 'https://careers.qualcomm.com/careers/job/446715287997-software-security-engineer?domain=qualcomm.com' }, idx);
  assert.equal(seen.date, '2026-10-02');
  assert.match(discardMatch({ url: 'https://www.linkedin.com/jobs/view/4407636757' }, idx).reason, /no sponsorship/);
  assert.equal(discardMatch({ url: 'https://careers.qualcomm.com/careers/job/111-other' }, idx), null);
});

test('blocker quotes: real clauses from discarded postings', () => {
  const kinds = (t) => blockerQuotes(t).filter((q) => !q.soft).map((q) => q.kind);
  assert.deepEqual(kinds('Active TS/SCI clearance with Polygraph required.'), ['clearance']);
  assert.deepEqual(kinds('Must be eligible to obtain and maintain a U.S. TS clearance PREFERRED QUALIFICATIONS - Experience with data'), ['clearance']);
  assert.deepEqual(kinds('This position requires that the candidate selected be a US Citizen.'), ['citizenship']);
  assert.deepEqual(kinds('Redwood Credit Union is not offering Visa transfers and/or sponsorships for this position.'), ['no-sponsorship']);
  assert.deepEqual(kinds('Bonus eligible You Will Receive The Following Benefits Medical, Dental, and Vision Insurance Applicants must be currently authorized to work in the US on a full-time basis now and in the future.'), ['no-sponsorship']);
  assert.deepEqual(kinds('Applicants must be a U.S. person to access export-controlled technology.'), ['export-control']);
  assert.deepEqual(kinds('Applicants must be U.S. persons as defined by ITAR.'), ['export-control']);
});

test('blocker quotes: preferences, boilerplate and commentary are not blockers', () => {
  const hard = (t) => blockerQuotes(t).filter((q) => !q.soft);
  assert.equal(hard('Ability to obtain and maintain a U.S. government clearance is preferred but not required.').length, 0);
  assert.equal(hard('Preferred Qualifications US Citizen with an active DoD TS clearance.').length, 0);
  assert.equal(hard('Location: Albany, NY Security Clearance: None Job Type: Full-Time').length, 0);
  assert.equal(hard('We comply with the Employee Polygraph Protection Act (EPPA).').length, 0);
  assert.equal(hard('Visa sponsorship: We sponsor visas, although we cannot successfully sponsor every visa for every role.').length, 0);
  assert.equal(hard('We consider applicants without regard to citizenship status or national origin.').length, 0);
  assert.equal(hard('Experience with high-security environments subject to regulations such as FedRAMP or ITAR.').length, 0);
  assert.equal(hard('No visa sponsorship, citizenship, or security clearance requirement was stated in the posting.').length, 0);
  assert.equal(hard('Will you now or in the future require sponsorship for employment visa status?').length, 0);
  assert.equal(hard('Visa sponsorship is available for this role.').length, 0);
  // EAR / export-licence conditions are evaluated as usual (the user's rule, 2026-11-30); quoted as soft.
  for (const t of [
    'This offer of employment is contingent upon the applicant being eligible to access U.S. export-controlled technology.',
    'Please note that any offer of employment may be conditioned on your authorization to receive software or technology controlled under these U.S. export laws without sponsorship for an export license.',
    'This position requires access to technology and/or source code subject to U.S. export control laws.',
  ]) {
    const q = blockerQuotes(t);
    assert.ok(q.length > 0 && q.every((x) => x.soft), t);
  }
});

test('blocker quotes: strong DL-framework / inference-engine experience is a blocker unless optional', () => {
  const kinds = (t) => blockerQuotes(t).filter((q) => !q.soft).map((q) => q.kind);
  // Real clauses (jds/stage1, 2026-11).
  assert.deepEqual(kinds('Strong experience in developing or using deep learning frameworks (e.g. PyTorch, JAX, TensorFlow, ONNX, etc) or inference engines and runtimes such as vLLM, SGLang, and MLC.'), ['dl-framework']);
  assert.deepEqual(kinds('Deep expertise in PyTorch or JAX, including distributed computing features.'), ['dl-framework']);
  assert.deepEqual(kinds('Expertise in deep learning frameworks and tensor libraries like PyTorch, TensorFlow, JAX/FLAX.'), ['dl-framework']);
  // Familiarity, "at least one framework" and a bare strength word elsewhere in the sentence are not it.
  for (const t of [
    'Experience with at least one deep learning framework (e.g., PyTorch, JAX, or equivalent).',
    'Strong programming skills in Python and/or C++, and experience with a deep learning framework such as PyTorch or JAX.',
    'Familiarity with machine learning and deep learning frameworks such as PyTorch, TensorFlow, JAX, vLLM.',
    'Technical Mastery: Strong hands-on capabilities in Python and modern ML/DL frameworks (e.g., PyTorch, Transformers).',
    'Strong experience in fuzzing and program analysis; PyTorch is used by our internal tools.',
  ]) assert.deepEqual(kinds(t), [], t);
  // Optional wording or a Preferred heading makes it soft.
  const soft = (t) => { const q = blockerQuotes(t).filter((x) => x.kind === 'dl-framework'); return q.length > 0 && q.every((x) => x.soft); };
  assert.ok(soft('Strong experience in deep learning frameworks such as PyTorch is a plus.'));
  assert.ok(soft('Nice to have: deep experience with inference engines such as vLLM or SGLang.'));
  assert.ok(soft('Minimum Qualifications\n- PhD in Computer Science\nPreferred Qualifications\n- Strong experience in developing or using deep learning frameworks (e.g. PyTorch, JAX)'));
  assert.ok(soft('What we need to see\n- BS in CS\nWays to stand out from the crowd\n- Expertise in training frameworks and inference engines'));
  // …and the same clause under a required heading stays hard.
  assert.deepEqual(kinds('Preferred Qualifications\n- Rust\nMinimum Qualifications\n- Strong experience in developing or using deep learning frameworks (e.g. PyTorch, JAX)'), ['dl-framework']);
});

test('blocker quotes read only the JD section and cap two quotes per kind', () => {
  const doc = '# Role\n\n**Notes:** requires TS/SCI per recruiter\n\n## Job Description (scraped 2026-11-29)\n\n'
    + 'Active Secret clearance required.\nMust hold a Top Secret clearance.\nTS/SCI with polygraph required.\n';
  const q = blockerQuotes(doc);
  assert.equal(q.length, 2);
  assert.ok(q.every((x) => !/recruiter/.test(x.quote)));
});

test('prepass: action per row, cache path confined to the root', () => {
  const files = { '/r/jds/stage1/a.md': '## Job Description\nUS citizenship is required for this role.', '/r/jds/stage1/b.md': '## Job Description\nBuild fuzzers.' };
  const rows = [
    { line: 1, url: 'https://jobs.bytedance.com/experienced/position/7698902624003229957/detail', company: 'ByteDance', title: 'RS', jdPath: 'jds/stage1/b.md' },
    { line: 2, url: 'https://a.example/1', company: 'A', title: 'VR', jdPath: 'jds/stage1/a.md' },
    { line: 3, url: 'https://b.example/2', company: 'B', title: 'VR', jdPath: 'jds/stage1/b.md' },
    { line: 4, url: 'https://c.example/3', company: 'C', title: 'VR', jdPath: null },
    { line: 5, url: 'https://d.example/4', company: 'D', title: 'VR', jdPath: '../../etc/passwd.md' },
  ];
  const out = prepass(rows, TRACKER, { root: '/r', readFile: (p) => files[p] ?? '', exists: (p) => p in files });
  assert.deepEqual(out.map((r) => r.action), ['skip-duplicate', 'confirm-blocker', 'triage', 'fetch-jd', 'fetch-jd']);
  assert.equal(out[4].jd, 'missing');
  const text = formatText(out);
  assert.match(text, /^stage2-prepass: 5 rows — skip-duplicate 1, check-duplicate 0, confirm-blocker 1, triage 1, fetch-jd 2/);
  assert.match(text, /DUP tracker #9391 Applied/);
  assert.match(text, /citizenship: "US citizenship is required for this role\."/);
});
