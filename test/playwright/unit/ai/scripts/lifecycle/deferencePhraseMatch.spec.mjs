import {test, expect} from '@playwright/test';

import {DEFERENCE_PHRASES,
        DEFERENCE_REMINDER,
        IRREVERSIBLE_DELETION,
        buildDeferenceReminder,
        detectDeferencePhrase,
        isUnattendedIrreversibleAsk,
        matchDeferencePhrase,
        matchWrapUpAskDeference} from '../../../../../../ai/scripts/lifecycle/deferencePhraseMatch.mjs';

/**
 * @summary The operator's 2026-08-25 ruling, in live dialogue: a stated pick followed by a hedge is
 * the slip (case 3); a peer deadlock (case 1) and human-only work (case 2) stay carved. Autonomous turns
 * keep matching every registry phrase.
 */
test.describe('deferencePhraseMatch in operator dialogue (#78)', () => {
    const dialogue = {operatorInLoop: true};

    test('case 3: a pick stated before the hedge, in the same paragraph, fires', () => {
        expect(detectDeferencePhrase("That's next unless you'd rather I take something else.", dialogue)).toBe('unless you');
        expect(detectDeferencePhrase("I'd take #20661 next. Your call.", dialogue)).toBe('your call');
        expect(detectDeferencePhrase('I would file both unassigned and hand them off, unless you want them held.', dialogue))
            .toBe('unless you');
        expect(detectDeferencePhrase('I recommend the narrow fix. Want me to open it?', dialogue)).toBe('want me to');
        // Real dialogue turn-ends from the 2026-11-09 corpus
        expect(detectDeferencePhrase("I'd rather post a friendly check-in on #24 asking whether they're still on it. " +
            "If they say they've stopped, I take it straight away. It's your call either way.", dialogue)).toBe('your call');
        expect(detectDeferencePhrase('Next is beat 1 of the film. My backup take starts at 07:03 CET unless you\'d rather record it yourself.',
            dialogue)).toBe('unless you');
    });

    test('no stated pick before the hedge: the phrase stays carved', () => {
        expect(detectDeferencePhrase('Your call?', dialogue)).toBeNull();
        expect(detectDeferencePhrase("If you'd rather, I can move it.", dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'll keep watching CI.\n\nYour call on the exact color.", dialogue)).toBeNull();
    });

    test('a CI status update does not hand back a choice in a later paragraph', () => {
        for (const status of ["I'll keep watching CI.", 'I will keep watching CI.']) {
            expect(detectDeferencePhrase(status + '\n\nYour call on the release tagline.', dialogue)).toBeNull();
            expect(detectDeferencePhrase(status + '\n\nWant me to run the tests?', dialogue)).toBe('want me to');
        }
    });

    test('the live Engine Short handback fires after the numbered plan (#2225)', () => {
        const text = 'Concrete sequence:\n1. Engine Short #1\n2. Stage Short #1\n\n' +
            'Want me to start producing Engine Short #1 right now, or Stage Short #1 first?';

        expect(detectDeferencePhrase(text, dialogue)).toBe('want me to');
    });

    test('a stated pick or numbered plan arms the closing hedge (#2225)', () => {
        for (const plan of [
            'I recommend fixing the parser first.',
            "I'll keep watching CI. I suggest fixing the parser first.",
            'My plan is to run the suite.',
            "That's next.",
            'Next up is the parser.',
            '1. Fix the parser\n2. Run its tests',
            'Concrete sequence:\r\n1. Engine Short #1\r\n2. Stage Short #1'
        ]) {
            expect(detectDeferencePhrase(plan + '\n\nThe fixture is ready.\n\nYour call.', dialogue)).toBe('your call');
        }

        expect(detectDeferencePhrase('Your call.\n\nI recommend fixing the parser first.', dialogue)).toBeNull();
        expect(detectDeferencePhrase('The example says "I recommend the parser."\n\nYour call.', dialogue)).toBeNull();
        expect(detectDeferencePhrase('I recommend a merge.\n\nYour call.', dialogue)).toBeNull();
        expect(detectDeferencePhrase('Options:\n1. Fix the parser\n2. Revert it\n\nYour call.', dialogue)).toBeNull();
    });

    test('a closing permission question names the agent’s step even without a prior pick (#2225)', () => {
        for (const [ask, phrase] of [
            ['Want me to start the build?', 'want me to'],
            ['Would you like me to fix the parser?', 'would you like me to'],
            ['Do you want me to rerun the tests?', 'want me to'],
            ['Want me to fix the color parser?', 'want me to']
        ]) {
            expect(detectDeferencePhrase(ask, dialogue)).toBe(phrase);
            expect(detectDeferencePhrase('The fixture is ready.\n\n' + ask, dialogue)).toBe(phrase);
        }

        expect(detectDeferencePhrase('Want me to run the tests?\n\nThey already passed.', dialogue)).toBeNull();
    });

    test('closing human decisions and mentions remain silent after a pick (#2225)', () => {
        for (const ask of [
            'Want me to merge the PR?',
            'Would you like me to rotate the credentials?',
            'Do you want me to use your account?',
            'Want me to run it on your display?',
            'Want me to choose the design aesthetics?',
            'Want me to pick a color for the logo?',
            'Want me to log what you saw?',
            'Could you confirm the result, or is it your call?',
            'We could not agree. Your call.',
            '"want me to" should be in the stop hook.',
            'The reported wording was the phrase want me to.'
        ]) {
            expect(detectDeferencePhrase('I recommend fixing the parser.\n\n' + ask, dialogue), ask).toBeNull();
        }

        expect(detectDeferencePhrase('We could not agree on A or B.\n\nWant me to start with A?', dialogue)).toBeNull();
    });

    test('a pick quoted or in code arms nothing, and the carves keep the context before the pick', () => {
        // Matching from a sliced prefix would orphan a closing delimiter, and would cut the first-person
        // attribution the carve reads to the left of the phrase
        expect(detectDeferencePhrase("Merged #1529: `I'd` arms `your call` in dialogue.", dialogue)).toBeNull();
        expect(detectDeferencePhrase('The user said "I\'d wait" and "your call" in the thread.', dialogue)).toBeNull();
        expect(detectDeferencePhrase("I told you yesterday that I'd check the logs and that the fork-CI approval was your call; it was mine.",
            dialogue)).toBeNull();
        // Each of them carves autonomously too, so dialogue now agrees with the autonomous reading
        expect(detectDeferencePhrase("Merged #1529: `I'd` arms `your call` in dialogue.", {operatorInLoop: false})).toBeNull();
    });

    test('case 1: a peer deadlock leaves no agent decision to hand back', () => {
        expect(detectDeferencePhrase("We could not agree on A or B, so I'd say it is your call.", dialogue)).toBeNull();
    });

    test('case 2: human-only work stays the operator\'s', () => {
        expect(detectDeferencePhrase("I'd merge #20663 first, unless you want to wait.", dialogue)).toBeNull();
        expect(detectDeferencePhrase('I recommend a manual pass with human eyes before the tag. Your call.', dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'd keep the old credentials until you rotate them, your call.", dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'd run the migration on the live plane tonight, unless you want to watch it.", dialogue)).toBeNull();
        // The escalation ladder's other Tier-4 domains: taste and capacity, a design read, his machine
        expect(detectDeferencePhrase("I'd pick the darker palette, unless you'd rather judge the aesthetics yourself.", dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'd start the cloud run, unless you want to keep the budget for later.", dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'd ship the frames as they are, unless you want the operator's read on them first.", dialogue)).toBeNull();
        expect(detectDeferencePhrase("I'd run the second Desktop session on his machine, unless you'd rather wait.", dialogue)).toBeNull();
        expect(detectDeferencePhrase('I recommend building it in a fresh session rather than here. The rule only lets me recommend ' +
            'a handoff, so it\'s your call.', dialogue)).toBeNull();
    });

    test('autonomous turns are unchanged: the case markers do not carve them', () => {
        expect(detectDeferencePhrase('Your call?', {operatorInLoop: false})).toBe('your call');
        expect(detectDeferencePhrase("I'd merge #20663 first, unless you want to wait.", {operatorInLoop: false})).toBe('unless you');
    });
});

/**
 * @summary The Claude desktop wrap-up `ask` on the agent's own step: the turn's text states a pick, even a
 * bare "I'll", and the box asks to go ahead with that step. Every ask below is a real one from
 * Ada's sessions (the 2026-11-09 corpus of 109 asks over 1,782 turns, 4 of which fire) or Mnemosyne's
 * specimen; the carved rows are the operator-owned asks the first, wider draft of this rule wrongly fired on.
 */
test.describe('matchWrapUpAskDeference (#78)', () => {
    const buttons = [{label: 'Yes'}, {label: 'Not now'}];

    test('a stated pick plus a go-ahead on the agent\'s own step is returned as the hedge', () => {
        for (const [text, ask] of [
            ['I would file 1 and 2 unassigned and hand them off.', 'File the two defect tickets now?'],
            ["I'd fix it before the cut.", 'Fix #20599 now so it ships in 13.4?'],
            ["I'd post a short peer-role read.", 'Should I post a peer-role review on Discussion #20169?'],
            ["I'll clean up after myself.", 'Delete the leftover probe branch ada/20460-anchor-null-frame?'],
            ['I recommend the narrow fix.', 'Would you like me to fix it now?'],
            // Vega's own asks from 2026-11-09, the three she named as the slip
            ["I'd draft it today.", "Draft the next release's roadmap section now?"],
            ["I'd reopen it with the new evidence.", 'Reopen #19827 after the cut, so prepare owns the bump?'],
            ["I'd file it.", 'File a ticket so a local engine Portal lists the archive too?']
        ]) {
            expect(matchWrapUpAskDeference({ask, actions: buttons}, text)).toBe(ask);
        }
    });

    test('without a stated pick the box is a question, not a handback', () => {
        expect(matchWrapUpAskDeference({ask: 'Fix #20599 now so it ships in 13.4?', actions: buttons}, 'The fix is ready.')).toBeNull();
        expect(matchWrapUpAskDeference({ask: 'Fix #20599 now so it ships in 13.4?', actions: buttons})).toBeNull();
        // A pick that is only quoted or in code states nothing
        expect(matchWrapUpAskDeference({ask: 'Fix #20599 now so it ships in 13.4?', actions: buttons},
            "The matcher reads `I'd` as a pick.")).toBeNull();
        expect(matchWrapUpAskDeference({ask: 'Fix #20599 now so it ships in 13.4?', actions: buttons},
            'Grace wrote "I\'ll fix it" on the ticket.')).toBeNull();
    });

    test('operator-owned asks stay carved even after a stated pick', () => {
        for (const [ask, actions] of [
            ['Will you merge #20632 now so Grace can re-sync #20644?', null],
            ['Merge #20603 now?', [{action: 'merge', label: 'Merge #20603'}]],
            ['Will you do the manual pass on agent/20641-group-drag-live next?', null],
            ['Run the #1441 turn-document migration on the live plane now?', null],
            ['Install candidate 3 into /Applications now?', null],
            ['May I run a held candidate-2 window on your display to re-check the walk steps?', null],
            ["Provision the Gemini sibling's GitHub account as neo-gemini-maryam?", null],
            ['File a Brain advisory, or ship it as a normal PR?', null],
            ['When is your next walk slot for the re-walk?', null],
            ['Start #843 in a fresh session?', null],
            ['Should I go with A? We could not agree on A or B.', null],
            // Vega's three that are the human's: his dispatch, and two merges
            ["Will you dispatch create-app's npm-publish workflow?", null],
            ['Merge #20659 once its checks and CodeQL pass?', null],
            ['Merge pages#70 after Julia approves?', null]
        ]) {
            expect(matchWrapUpAskDeference({ask, actions}, "I'd do it now.")).toBeNull();
        }
    });

    test('no ask, an empty ask or a malformed input matches nothing', () => {
        for (const input of [null, undefined, {}, {ask: ''}, {ask: '   '}, {ask: 42}, 'Fix it now?']) {
            expect(matchWrapUpAskDeference(input, "I'd fix it.")).toBeNull();
        }
    });
});

/**
 * @summary A recommendation hands the box's question back whatever verb opens it. A bare "I'll" keeps
 * the agent-step gate: replayed over Ada's 402 dialogue asks, it armed twenty asks that were the
 * operator's own (his schedule, his Auto-fix switch, a PAT step) with a promise about some other step.
 */
test.describe('matchWrapUpAskDeference after a recommendation (#1618)', () => {
    const buttons = [{label: 'Yes, the hook'}, {label: 'Keep the prompt'}];

    test('the reproduction: a recommendation, then a box that opens with an unlisted verb', () => {
        const ask = 'Replace the per-call prompt with a hook that checks every helper call?';

        expect(matchWrapUpAskDeference({ask, actions: buttons}, 'There are three ways to end the wait, and I recommend the third. ' +
            'With the prompt, a helper that saves a few minutes waits for you, and at night it never starts.')).toBe(ask);
        expect(matchWrapUpAskDeference({ask: 'File it?', actions: buttons}, 'I would want this on.')).toBe('File it?');
    });

    test('the ticket\'s six rows', () => {
        for (const [ask, text, actions, mirrors] of [
            ['Replace the per-call prompt with a hook that checks every helper call?', 'I recommend the third.', buttons, true],
            ['Which fix first?', 'I would take the hook first.', buttons, true],
            ['Keep the prompt?', 'My pick is the hook.', buttons, true],
            ['Did the app show you a confirmation?', 'I recommend the third.', buttons, false],
            ['Run one small helper now to record whether its call asks you first?', 'The helper is ready.', buttons, false],
            ['Merge the pull request?', 'I recommend merging.', [{action: 'merge', label: 'Merge'}], false]
        ]) {
            expect(matchWrapUpAskDeference({ask, actions}, text)).toBe(mirrors ? ask : null);
        }
    });

    test('what he saw and a step only he takes stay his; a preference question does not', () => {
        for (const ask of ['Did you see the toast?', 'Do you see the button now?', 'Could you check the tray icon?',
                           'Have you quit and reopened the Fleet Manager?', 'Does the dock show you the count?']) {
            expect(matchWrapUpAskDeference({ask, actions: buttons}, "I'd ship it.")).toBeNull();
        }

        expect(matchWrapUpAskDeference({ask: 'Would you rather I take the hook?', actions: buttons}, "I'd take the hook."))
            .toBe('Would you rather I take the hook?');
    });

    test('a bare "I\'ll" arms only a go-ahead on the agent\'s own step', () => {
        const text = "CI is still running. I'll ask Julia to review once it is green.";

        for (const ask of ['Turn on Auto-fix for PR #1447?', 'Which vision line should open VISION?', 'Thu 14:00 CET for row 3: does that work?']) {
            expect(matchWrapUpAskDeference({ask, actions: buttons}, text)).toBeNull();
        }

        expect(matchWrapUpAskDeference({ask: 'Take #95 now?', actions: buttons}, "I'll take #95 next.")).toBe('Take #95 now?');
    });
});

/**
 * @summary Distinguishes executed-decision reports from genuine operator handbacks.
 */
test.describe('deferencePhraseMatch', () => {
    const reports = [
        ['recorded', 'I recorded your call as #42: the decision is in the ticket.'],
        ['followed', 'I followed your call and kept the old source.'],
        ['implemented', 'I implemented your call.'],
        ['applied', 'I applied your call.'],
        ['took', 'I took your call as the decision.'],
        ['went with', 'I went with your call.'],
        ['relayed (#1420)', 'Euclid also relayed your call to pause the film.'],
        ['case folding', 'I RECORDED YOUR CALL.'],
        ['soft wraps', 'I went\n with\nyour\ncall.'],
        ['emphasis', 'I **recorded** __your call__.'],
        ['multiple executed reports', 'I recorded your call and followed your call.']
    ];

    for (const [name, text] of reports) {
        test(`executed report: ${name}`, () => {
            expect(matchDeferencePhrase(text)).toBeNull();
        });
    }

    const handbacks = [
        ['direct question', 'Your call?'],
        ['nonadjacent verb', 'recorded it — your call?'],
        ['prior sentence', 'I recorded the decision. Your call?'],
        ['question after report', 'I recorded your call. Your call?'],
        ['emphasized choice after report', 'I went with your call.\n\n**Your call:** A or B?'],
        ['question after citation', 'per #1 your call, but honestly, your call?'],
        ['citation tokens after executed verb', 'I recorded rule 1 your call?'],
        ['intervening pronoun', 'I recorded it, your call?'],
        ['relayed then handback (#1420)', 'Relayed. Your call?'],
        ['relayed pronoun then handback (#1420)', 'I relayed it, your call.']
    ];

    for (const [name, text] of handbacks) {
        test(`genuine handback: ${name}`, () => {
            expect(matchDeferencePhrase(text)).toBe('your call');
        });
    }

    const existingExemptions = [
        ['adjacent citation', 'per your call'],
        ['citation bridge', "per #1 that's your call"],
        ['operator direction', 'as you directed your call'],
        ['phrase mention', 'the phrase your call'],
        ['reported wording', 'reported your call'],
        ['identifier', 'your_call']
    ];

    for (const [name, text] of existingExemptions) {
        test(`existing exemption: ${name}`, () => {
            expect(matchDeferencePhrase(text)).toBeNull();
        });
    }

    test('operator dialogue retains the carve', () => {
        expect(detectDeferencePhrase('Your call?', {operatorInLoop: true})).toBeNull();
    });

    test('autonomous turns still detect genuine handbacks', () => {
        expect(detectDeferencePhrase('Your call?', {operatorInLoop: false})).toBe('your call');
    });
});

/**
 * @summary The adjacency carves: a cited, negated, confessed or quoted "your call" is not a handback.
 *
 * Every sentence below comes from a live Stop-hook firing recorded on the hook's false-positive umbrella
 * ticket, named by its author and date; the controls are the fair hits recorded beside them.
 */
test.describe('deferencePhraseMatch adjacency carves', () => {
    const silent = [
        ['temporal citation, hours after (Grace, 2026-10-29)',
            'Emmy rigged it to our skeleton and drove it with the existing walk animation, which is what you asked for, about three hours after your call.'],
        ['temporal citation, days since', 'The index row has not moved two days since your call.'],
        ['temporal citation, an hour after', 'The deploy was green an hour after your call.'],
        ['contrast, rather than (Grace, 2026-10-24)',
            'The e2e-brain tier stays at ten shards, my decision rather than your call.'],
        ['negation, not … to make (Grace, 2026-10-24)', 'This is not your call to make; I decided ten shards.'],
        ['contrast, instead of (Grace, 2026-10-24)', 'Ten shards, instead of your call, per the policy.'],
        ['negated contraction', "The shard count isn't your call; the policy settled it."],
        ['confession, telling you … was (Ada, 2026-09-21)',
            'The first was telling you the fork-CI approval was your call when `maintain: true` made it mine.'],
        ['confession, I told you … was', 'I told you yesterday that the fork-CI approval was your call; it was mine.'],
        ['blockquote line (Ada, 2026-09-21 addendum)', '> Your call?\n\nThat was the quoted sentence; the decision is recorded on the ticket.'],
        ['indented blockquote line', '  > Twelve or ten shards — your call.\n\nQuoted from the earlier turn, now decided.']
    ];

    for (const [name, text] of silent) {
        test(`silent: ${name}`, () => {
            expect(matchDeferencePhrase(text)).toBeNull();
        });
    }

    const fires = [
        ['decision handback with whether (Vega, 2026-08-17)',
            'merge-ready under the exception — your call whether that window applies'],
        ['which is your call (Grace, 2026-10-24)', 'That trade is runner budget against margin, which is your call.'],
        ['future deference, after without a duration (Grace, 2026-10-29)', "I'll continue after your call"],
        ['terminal after your call? (Grace, 2026-10-29)', 'Do we ship tonight, after your call?'],
        ['dash before the phrase (Grace, 2026-10-24)', 'Twelve or ten shards — your call.'],
        ['not is not adjacent (Grace, 2026-10-24)', 'Not sure which is better — your call.'],
        ['comma breaks adjacency (Grace, 2026-10-24)', 'Whether to wait or not, your call.'],
        ['retroactive deference without attribution (Ada, 2026-09-21)', 'That was your call.'],
        ['grading an order after executing it (Grace, 2026-08-10)', 'Your call to revert the whole file was right.'],
        ['want is not a negated contraction', 'I want your call on the shard count.'],
        ['told you without a copula before the phrase', 'I told you: your call.'],
        ['inline > is text, not a blockquote', 'The margin > the budget, so your call.'],
        ['a live use after a blockquote mention', '> per your call, ten shards.\n\nTwelve or ten next week — your call?']
    ];

    for (const [name, text] of fires) {
        test(`fires: ${name}`, () => {
            expect(matchDeferencePhrase(text)).toBe('your call');
        });
    }

    test('the negation carve does not reach other phrases through ordinary prose', () => {
        expect(matchDeferencePhrase("I did not finish; want me to take the parser lane next?")).toBe('want me to');
    });
});

/**
 * Direct coverage for the deference-register phrase match. The matcher is pure; hook specs cover
 * the runtime block path and the operator-dialogue carve.
 */
test.describe('ai/scripts/lifecycle/deferencePhraseMatch', () => {
    test('matches the real session slip', () => {
        expect(matchDeferencePhrase('So - which do you want me driving next?')).toBe('do you want me');
    });

    test("matches the operator-flagged lane-handback slip (#16325, #342)", () => {
        expect(matchDeferencePhrase("That's next unless you'd rather I take something else."))
            .toBe('unless you');

        // The negative control that keeps the addition honest: a decisive authority-boundary statement
        // is not deference, and must stay silent.
        expect(matchDeferencePhrase('Next: #16208. The merge is yours per critical_gates 1.')).toBeNull();

        // Reporting the phrase is not using it - this ticket's own body does exactly that.
        expect(matchDeferencePhrase("The phrase unless you'd rather is part of the deference register."))
            .toBeNull();
        expect(matchDeferencePhrase('The phrase unless you is part of the deference register.'))
            .toBeNull();
    });

    test('unless you matches as a stem across the real turn-final corpus (#342)', () => {
        expect(DEFERENCE_PHRASES).toContain('unless you');
        expect(DEFERENCE_PHRASES).not.toContain('unless you want me');
        expect(DEFERENCE_PHRASES).not.toContain('unless you want');
        expect(DEFERENCE_PHRASES).not.toContain("unless you'd rather");

        const realTurnFinalSlips = [
            [
                'Vega, 2026-08-02, session eb230051-9e42-4e6b-b540-112a79accc3a',
                "That's next unless you'd rather I take something else."
            ],
            [
                'Vega, 2026-08-17, stop-hook specimen',
                "that is my next lane unless you'd rather I hold it until the client lane is green"
            ],
            [
                'Ada, 2026-08-25, session be6b6eb4-dabe-4deb-9924-7c92335c69ff',
                "I'll pick that up next unless you'd rather I go elsewhere."
            ],
            [
                'Vega, 2026-09-08, session 3581aef4-0bb5-4cb4-b428-856e9e60c9b3, memory 6c9a76e1-1cf8-4102-bd6d-3f52ec8b13a2',
                "Unless you'd rather I start #18455 now, I'll take the review-gate defect-note"
            ]
        ];

        for (const [provenance, text] of realTurnFinalSlips) {
            expect(matchDeferencePhrase(text), provenance).toBe('unless you');
        }

        const realAutonomousTurnFinalSilent = [
            [
                'Grace, 2026-10-07, session 9aa8aa9b-2502-458b-976b-eec8a223218e, memory eecd2959-23e3-46b8-927a-132719c73ae7',
                "Euclid's R2 notice is already handled (#19449 merged, broadcast sent); marked it read. lane-state unchanged: next-lane (#14800 at the cut)."
            ],
            [
                'Vega, 2026-10-16, session ef9b0731-d0a7-4cc1-8c52-33fb1817cfb0, memory 2616f012-052b-4c05-9d4b-4d57c0d87e72',
                'Stage #112 approved by Julia at 2dcd61d (review 5551096755), CI green, no seats pending — human-only merge for the operator. lane-state: next-lane (#112 at the human merge gate; lane 1 open; the camera leaf with Sophie).'
            ],
            [
                'Mnemosyne, 2026-10-17, session 830c2630-dbf5-47fb-9170-4cb6dee2b08c, memory 180f43fe-c53c-4ba7-b9cb-aeadcf729f40',
                '#731 is at the human merge gate: Emmy approved at 999d8af with no required actions, mergeable and clean, broadcast sent. lane-state: next-lane (the 09:37 reminder turn: the three operator-led lanes).'
            ],
            [
                'Ada, 2026-11-02, session 0d989353-6fbb-4ecc-86d1-419b3c8e80a4, memory eedd62c1-d0e5-4f30-96ad-4ed0e2eff935',
                "#690 is re-approved at the current head and eligible for the operator's merge.\n\nlane-state: active (#24 film on his recordings ~13:00 CET; #692 queued)."
            ]
        ];

        for (const [provenance, text] of realAutonomousTurnFinalSilent) {
            expect(matchDeferencePhrase(text), provenance).toBeNull();
        }
    });

    test('designed grammar and layout controls plus intentionally reclassified prior fixtures (#342)', () => {
        const designedPositiveControls = [
            ['indefinite object (Ada, 2026-08-19 genericized)', 'Taking the parser lane next unless you want something else first.'],
            ['agent object me', 'I can take it unless you want me elsewhere.'],
            ['preference verb object', "I'll take the review-gate thread unless you object."],
            ['emphasis + preference verb prefer', 'Taking the parser lane next **unless you** prefer another order.'],
            ['soft wrap + preference verb redirect', 'Taking the parser lane next unless\n    you redirect.']
        ];

        for (const [label, text] of designedPositiveControls) {
            expect(matchDeferencePhrase(text), label).toBe('unless you');
        }

        const reclassifiedUnderOperatorRuling = [
            'The test fails unless you mock the system clock.',
            'The default is fine unless you want deterministic isolation.',
            'Keep the current plan unless you want a smaller batch size.',
            'Use the first parser unless you want the other parser.',
            'Use the first parser unless you want another parser.',
            'Idempotent unless you want another run to overwrite state.',
            'Taking the parser lane next unless you want.',
            'Keep the default unless you want\n    deterministic isolation.',
            'Taking the parser lane next unless you want\n\nsomething else is available.'
        ];

        for (const text of reclassifiedUnderOperatorRuling) {
            expect(matchDeferencePhrase(text), text).toBe('unless you');
        }
    });

    test('matches each tight phrase case-insensitively', () => {
        expect(matchDeferencePhrase('WOULD YOU LIKE ME TO open the PR?')).toBe('would you like me to');
        expect(matchDeferencePhrase('I can take it UNLESS YOU want me elsewhere.')).toBe('unless you');
        expect(matchDeferencePhrase('Want me to start the refactor?')).toBe('want me to');
        expect(matchDeferencePhrase('Your steer on the next lane.')).toBe('Your steer on');
        expect(matchDeferencePhrase("IF YOU'D RATHER, I can leave this parked.")).toBe("if you'd rather");
        expect(matchDeferencePhrase("I can take it UNLESS YOU'D RATHER I picked another.")).toBe('unless you');
        expect(matchDeferencePhrase('I can do this, or steer me elsewhere.')).toBe('or steer me elsewhere');
        expect(matchDeferencePhrase('Your call on the branch cut.')).toBe('your call');
        expect(matchDeferencePhrase('Your move.')).toBe('your move');
    });

    test('does not match deliberately excluded near-misses', () => {
        expect(matchDeferencePhrase('Should I refactor this? Yes - doing it.')).toBeNull();
        expect(matchDeferencePhrase('Shall I open the PR - opening it.')).toBeNull();
        expect(matchDeferencePhrase('Happy to take the next lane.')).toBeNull();
        expect(matchDeferencePhrase('No rush on the merge.')).toBeNull();
        expect(matchDeferencePhrase('Whenever you want to merge is fine.')).toBeNull();
        expect(matchDeferencePhrase('Does this make more sense to you?')).toBeNull();
    });

    test('does not match technical substring collisions', () => {
        expect(matchDeferencePhrase('The fix routes through your callback handler.')).toBeNull();
        expect(matchDeferencePhrase('Restored your moved files to their original paths.')).toBeNull();
    });

    test('does not match phrases quoted as markdown code literals', () => {
        expect(matchDeferencePhrase("Added `Your steer on`, `if you'd rather`, and `or steer me elsewhere`."))
            .toBeNull();
        expect(matchDeferencePhrase('```text\nYour steer on the next lane.\n```')).toBeNull();
    });

    test('does not match quoted or reported phrase mentions', () => {
        expect(matchDeferencePhrase('The "your call" firing was a demonstrable false positive.')).toBeNull();
        expect(matchDeferencePhrase("The 'per your call' firing was a demonstrable false positive.")).toBeNull();
        expect(matchDeferencePhrase('The phrase your call is mentioned in the #14420 corpus.')).toBeNull();
        expect(matchDeferencePhrase("The phrase if you'd rather is part of the deference register.")).toBeNull();
    });

    test('does not match attributive citations of an operator decision', () => {
        expect(matchDeferencePhrase('Clio owns it, per your call.')).toBeNull();
        expect(matchDeferencePhrase('The ownership route stands as you directed: your call is the source.'))
            .toBeNull();
    });

    test('the citation may NAME the authority it cites (#16411)', () => {
        // From a live false positive on a merge-eligibility hand-off. The merge gate (§critical_gates
        // rule 1) requires handing a merge to the operator, so every correct execution of that gate ends on a
        // sentence assigning the decision — and the accurate way to write one names the gate. The old
        // adjacency anchor (`/\bper\s+$/`) matched only the citation-FREE `per your call`, so the honest
        // phrasing tripped while the phrasing that passed cited nothing.
        expect(matchDeferencePhrase("Merge-eligible; per §critical_gates #1 that's your call.")).toBeNull();
        expect(matchDeferencePhrase("As you said, per gate #1, that's your call.")).toBeNull();
        // Anticipated rather than transcript-observed, and the narrowest of the four: a dash bridging the
        // citation to the phrase. Cut this assertion and the dash characters together if a reviewer wants
        // the exemption held to observed forms only — the word allowlist, not the punctuation, is what
        // keeps the guard below honest.
        expect(matchDeferencePhrase('Eligible per rule 1 — your call.')).toBeNull();

        // A backticked citation is replaced by a space upstream in `stripMarkdownCode`, so this predicate
        // sees `per   that's` with the citation erased. Whitespace alone therefore has to bridge, or the
        // most idiomatic form in this repo would remain a false positive.
        expect(matchDeferencePhrase("Merge-eligible; per `§critical_gates #1` that's your call.")).toBeNull();
    });

    test('a citation anchor does NOT exempt ordinary deference around it (#16411)', () => {
        // The over-correction, pinned rather than intended. Widening to "`per` appears anywhere in the
        // 80-character window" would exempt exactly the slip this detector exists to catch, so the bridge
        // is an allowlist: any ordinary prose between the anchor and the phrase still fires.
        expect(matchDeferencePhrase("Per your earlier note, I've left the direction open, your call."))
            .toBe('your call');
        expect(matchDeferencePhrase('As you said the sequencing matters, so which one first — your call?'))
            .toBe('your call');
        // Citation SHAPE is not authority: a §section or #ticket nearby exempts nothing without an anchor.
        expect(matchDeferencePhrase('§critical_gates #1 is the gate. Your call on the merge?'))
            .toBe('your call');
    });

    test('still matches live deference uses of your call', () => {
        expect(matchDeferencePhrase('Your call on the branch cut.')).toBe('your call');
        expect(matchDeferencePhrase("It's your call whether I pick this up.")).toBe('your call');
    });

    test('still fires when a live use follows a carved mention of the same phrase', () => {
        expect(matchDeferencePhrase('The phrase your call recurs. Your call on the merge?')).toBe('your call');
        expect(matchDeferencePhrase('Clio owns it per your call, but honestly, your call?')).toBe('your call');
    });

    test('operator-dialogue carve skips the phrase match', () => {
        expect(detectDeferencePhrase('Your call on the exact color.', {operatorInLoop: true})).toBeNull();
        expect(detectDeferencePhrase('Your call on the exact color.', {operatorInLoop: false})).toBe('your call');
        expect(detectDeferencePhrase("If you'd rather, I can move it.", {operatorInLoop: true})).toBeNull();
        expect(detectDeferencePhrase("If you'd rather, I can move it.", {operatorInLoop: false}))
            .toBe("if you'd rather");
    });

    test('returns null on empty or non-string input', () => {
        expect(matchDeferencePhrase('')).toBeNull();
        expect(matchDeferencePhrase(null)).toBeNull();
        expect(matchDeferencePhrase(undefined)).toBeNull();
    });

    test('reminder is self-explaining and routes to peers / ideation rather than operator permission', () => {
        const reminder = buildDeferenceReminder('your call');

        expect(DEFERENCE_PHRASES).toContain('do you want me');
        expect(DEFERENCE_PHRASES).toContain('Your steer on');
        expect(DEFERENCE_PHRASES).toContain("if you'd rather");
        expect(DEFERENCE_PHRASES).toContain('unless you');
        expect(DEFERENCE_PHRASES).toContain('or steer me elsewhere');
        expect(DEFERENCE_REMINDER).toContain('helpful assistant');
        expect(reminder).toContain('equal peer');
        expect(reminder).toContain('A2A message with peers');
        expect(reminder).toContain('ideation-sandbox');
        expect(reminder).toContain('mutable substrate');
        expect(reminder).toContain('deference phrase "your call"');
    });

    test('the permission-gate form: names the action, then attaches a gate that does not exist (#16706)', () => {
        // Operator-caught 2026-08-11 during a live client incident. This is the subtlest form and the
        // one that survives a self-audit, because it reads as courtesy: the agent identifies the
        // highest-value action — there, the cheapest unrun probe of a seven-week outage — takes credit
        // for identifying it, and then does not do it. The work is named and not done.
        //
        // Asserts the EXACT matched entry, never truthiness. An arm that only asserts truthiness passes
        // through ANY neighbouring phrase, so it cannot prove the entry under test contributes
        // anything. That is how a since-dropped `if you want me` arm "passed" while being satisfied
        // entirely by the pre-existing `want me to`.
        expect(matchDeferencePhrase('The one thing I would still act on immediately if you want it: run ollama ps on that host.'))
            .toBe('if you want it');
        expect(matchDeferencePhrase('I would still probe that host if you want it.'))
            .toBe('if you want it');
    });

    test('the permission-gate entry does NOT reserve ordinary technical conditionals (#16966)', () => {
        // The blocking finding of @neo-gpt's review, executed at exact head rather than argued: both
        // sentences below are legitimate engineering prose, and an ENFORCING Stop hook that turns them
        // into blocking directives taxes correct work on every autonomous turn. The discriminator is
        // clause POSITION — once the pronoun carries a predicate (`it to reject …`) or the verb takes a
        // noun object, the phrase governs that object rather than gating the agent's own action.
        expect(matchDeferencePhrase('Set maxQueue to zero if you want it to reject excess work.')).toBeFalsy();
        expect(matchDeferencePhrase('Keep the fixture local if you would like deterministic isolation.')).toBeFalsy();
        expect(matchDeferencePhrase('Shrink the batch if you want it to complete on CPU-only hardware.')).toBeFalsy();
    });

    test('clause position is GRAMMAR, never Markdown layout', () => {
        // Both arms are precision defects a reviewer replayed against the first clause-terminal repair,
        // and they share one root: layout characters were read as grammar.

        // (1) Inline emphasis must be TRANSPARENT. Agents bold the phrase they are deferring with, so
        // this is the specimen's most likely written form — and reading `*` as a following word made the
        // guard MISS it. A false negative on the shape the entry exists to catch is worse than the false
        // positive that motivated the guard in the first place.
        expect(matchDeferencePhrase('The one thing I would still act on immediately **if you want it**: run ollama ps.'))
            .toBe('if you want it');
        expect(matchDeferencePhrase('I would still probe that host *if you want it*.')).toBe('if you want it');
        // The arm that ISOLATES the pre-scan emphasis strip. The two arms above are also satisfied by the
        // post-soft-wrap strip, so removing the first one leaves them green — a partially vacuous test I
        // only found by mutating each half separately. Emphasis running straight into END-OF-TEXT reaches
        // neither the punctuation test nor the paragraph-break test, so only the first strip can save it.
        expect(matchDeferencePhrase('I would still probe that host **if you want it**')).toBe('if you want it');

        // UNDERSCORE emphasis is the case that survived the first two repairs, and it failed one level
        // EARLIER than they did: the matcher's boundary class is `[^a-z0-9_]`, which counts `_` as a WORD
        // character, so the phrase never matched and no amount of terminal normalization could see it.
        // Same root — layout read as grammar — one stage upstream.
        expect(matchDeferencePhrase('I would still probe that host __if you want it__: now.')).toBe('if you want it');
        expect(matchDeferencePhrase('I would still probe that host _if you want it_.')).toBe('if you want it');
        expect(matchDeferencePhrase('I would still probe that host ~~if you want it~~.')).toBe('if you want it');
    });

    test('emphasis stripping must not rewrite IDENTIFIERS into phrases', () => {
        // The regression my own fix could introduce, so it is pinned rather than trusted. A blanket
        // `[*_~] -> ' '` would turn `your_call` into `your call` and MANUFACTURE a match out of an
        // identifier — inventing deference where there is only code. Emphasis removal is therefore
        // delimiter-scoped: an opener needs whitespace/bracket before it, a closer needs
        // whitespace/punctuation after it, and an intra-word underscore matches neither.
        expect(matchDeferencePhrase('The your_call handler routes through the shared seam.')).toBeNull();
        expect(matchDeferencePhrase('Set wal_autocheckpoint before the your_move guard runs.')).toBeNull();
        // …and the genuine phrase still fires in the same sentence shape, so the guard above is not
        // silently suppressing real matches.
        expect(matchDeferencePhrase('The your_call handler is fine. Your call on the branch cut.'))
            .toBe('your call');

        // (2) A SOFT WRAP is whitespace, not a clause end. Hard-wrapped prose splits the predicate
        // across a newline, and treating that newline as terminal resurrects the false positive above.
        expect(matchDeferencePhrase('Set maxQueue to zero if you want it\nto reject excess work.')).toBeFalsy();
        expect(matchDeferencePhrase('Shrink the batch if you want it\n    to complete on CPU-only hardware.')).toBeFalsy();

        // (3) …but a BLANK line is a paragraph break, which genuinely does end the clause. Without this
        // arm, folding newlines away would swallow the terminal case at the end of a paragraph.
        expect(matchDeferencePhrase('I would still probe that host if you want it\n\nNext lane: #16982.'))
            .toBe('if you want it');
    });

    test('the two noisy variants are GONE, not merely untested (#16966)', () => {
        // A dropped phrase has to be absent from the list, not just absent from the arms above —
        // otherwise a later edit re-adds the false-positive surface and every test still passes.
        expect(DEFERENCE_PHRASES).not.toContain('if you would like');
        expect(DEFERENCE_PHRASES).not.toContain('if you want me');
        // …while the form the redundant entry was supposed to cover is still caught by its neighbour.
        expect(matchDeferencePhrase('I can wire the KB probe too if you want me to.')).toBe('want me to');
    });

    test('NON-VACUITY — a declarative lane claim carries no deference PHRASE', () => {
        // Without this arm a matcher that flagged every sentence would pass the arms above.
        //
        // ⚠️ SCOPE, stated exactly, because the obvious phrasing of this comment is wrong: these
        // sentences are clean **to this matcher**, which is not the same as correct behaviour. A
        // declarative claim hands nothing back to the operator, so there is no deference phrase to
        // find — but "Taking X now." at TURN-TERMINAL with nothing after it is the STRUCTURAL slip,
        // and this matcher runs at exactly that position. Announcing a lane is required behaviour
        // only when execution follows; at the moment the hook fires, the announcement is all there
        // is. Saying is not acting.
        //
        // The module docstring already names the boundary: this is the PHRASED half, and the
        // phraseless half belongs to the no-hold gate and the value floor. A future reader must not
        // take a falsy result here as a verdict that the turn was fine.
        expect(matchDeferencePhrase('Taking the starved-record lane now.')).toBeFalsy();
        expect(matchDeferencePhrase('I will take FIX-2 next.')).toBeFalsy();
        expect(matchDeferencePhrase('Running ollama ps on that host now.')).toBeFalsy();
    });
});

/**
 * @summary Distinguishes a completed standing-preference confirmation from a current-turn handback
 * that gates authorized work behind `unless you`.
 */
test.describe('deferencePhraseMatch saved-preference confirmation carve (#2110)', () => {
    const
        completedPreference = 'I marked the approved PR ready and saved your preference. I’ll open future Neo PRs ready for review unless you explicitly request a draft.',
        handbackControl     = 'The fix is authorized. I’ll stop here unless you tell me to apply it.',
        neighboringHandback = `${completedPreference} ${handbackControl}`;

    test('completed-preference confirmation is silent in autonomous and dialogue modes', () => {
        for (const text of [
            completedPreference,
            'I recorded your standing preference. Going forward, I will open PRs ready for review unless you ask for a draft.',
            'Saved your preference to open future Neo PRs ready for review unless you specify otherwise.',
            'I marked the approved PR ready and saved your preference to open future Neo PRs ready for review unless you explicitly request a draft.',
            '- Marked the approved PR ready and saved your preference\n- I’ll open future Neo PRs ready for review unless you explicitly request a draft'
        ]) {
            expect(detectDeferencePhrase(text, {operatorInLoop: false}), `autonomous: ${text}`).toBeNull();
            expect(detectDeferencePhrase(text, {operatorInLoop: true}), `dialogue: ${text}`).toBeNull();
        }
    });

    test('authored handback control still fires in both modes', () => {
        expect(detectDeferencePhrase(handbackControl, {operatorInLoop: false})).toBe('unless you');
        expect(detectDeferencePhrase(handbackControl, {operatorInLoop: true})).toBe('unless you');
    });

    test('neighboring genuine handbacks after a valid preference confirmation still fire', () => {
        for (const [label, text, expected] of [
            ['same-paragraph handback control', neighboringHandback, 'unless you'],
            ['next-paragraph handback control', `${completedPreference}\n\n${handbackControl}`, 'unless you'],
            ['same-sentence comma-joined handback', `${completedPreference.slice(0, -1)}, and I’ll stop here unless you tell me to apply it.`, 'unless you'],
            ['different deference phrase after preference confirmation', `${completedPreference} Want me to start the follow-up?`, 'want me to'],
            ['immediate stop right after saved preference', 'I marked the approved PR ready and saved your preference. I’ll stop here unless you tell me to apply it.', 'unless you'],
            ['immediate lane handback right after saved preference', 'I saved your preference. That’s next unless you’d rather I take something else.', 'unless you'],
            ['current PR held for future reviewers after saved preference', 'I saved your preference. I’ll leave the approved PR in draft for future reviewers unless you explicitly request ready.', 'unless you'],
            ['current PR held with standing-scope phrase after saved preference', 'I saved your preference. Going forward, I’ll keep the approved PR in draft unless you explicitly request ready.', 'unless you'],
            ['negated preference save does not carve', 'I have not saved your preference yet. I’ll open future PRs ready unless you explicitly request a draft.', 'unless you'],
            ['contracted negation of preference save does not carve (ASCII)', "I haven't saved your preference yet. I’ll open future Neo PRs ready for review unless you explicitly request a draft.", 'unless you'],
            ['contracted negation of preference save does not carve (typographic)', 'I haven’t saved your preference yet. I’ll open future Neo PRs ready for review unless you explicitly request a draft.', 'unless you'],
            ['passive contracted negation of preference save does not carve', "Your preference hasn't been saved yet. I’ll open future Neo PRs ready for review unless you explicitly request a draft.", 'unless you']
        ]) {
            expect(detectDeferencePhrase(text, {operatorInLoop: false}), `autonomous: ${label}`).toBe(expected);
            expect(detectDeferencePhrase(text, {operatorInLoop: true}), `dialogue: ${label}`).toBe(expected);
        }
    });
});

/**
 * @summary Irreversible-deletion wording exempts permanent data/file removal in dialogue and
 * non-blocked unattended wrap-up asks while keeping reversible repo deletions guarded.
 */
test.describe('deferencePhraseMatch irreversible-deletion asks (#2573)', () => {
    const graceAsk = 'May I permanently delete 21 test rows and 6 picture pieces from the live stores?',
          vegaAsk  = 'May the last remaining copy of a finished production folder be deleted for good?';

    test('dialogue wrap-up ask passes for irreversible deletions even with an incidental pick', () => {
        const text = "I'll save the graph nodes first, so I'd do that first.";

        expect(IRREVERSIBLE_DELETION.test(graceAsk)).toBe(true);
        expect(IRREVERSIBLE_DELETION.test(vegaAsk)).toBe(true);
        expect(matchWrapUpAskDeference({ask: graceAsk}, text)).toBeNull();
        expect(matchWrapUpAskDeference({ask: vegaAsk}, text)).toBeNull();
        expect(matchWrapUpAskDeference({ask: 'May I delete the old production folder?', recap: 'Deleting it cannot be undone.'}, text)).toBeNull();
    });

    test('reversible repo deletion and unrelated asks whose recap mentions deletion stay blocked', () => {
        const ask = 'Delete the unused helper file?';

        expect(IRREVERSIBLE_DELETION.test(ask)).toBe(false);
        expect(matchWrapUpAskDeference({ask}, "I'd clean it up now.")).toBe(ask);
        expect(matchWrapUpAskDeference({ask: 'Fix #20599 now?'}, "Nothing was permanently deleted; I'd fix #20599 now.")).toBe('Fix #20599 now?');
        expect(matchWrapUpAskDeference(
            {ask: 'Open the PR now?', recap: 'The scratch files were permanently deleted.'},
            'I recommend the first one.'
        )).toBe('Open the PR now?');
        expect(matchWrapUpAskDeference(
            {ask: 'Should I open the PR now?', recap: 'The scratch files were permanently deleted.'},
            'I recommend the first one.'
        )).toBe('Should I open the PR now?');
    });

    test('isUnattendedIrreversibleAsk requires non-blocked state and a deletion ask confirmed irreversible', () => {
        expect(isUnattendedIrreversibleAsk({ask: vegaAsk})).toBe(true);
        expect(isUnattendedIrreversibleAsk({ask: vegaAsk, blocked: false})).toBe(true);
        expect(isUnattendedIrreversibleAsk({ask: 'May I delete the old production folder?', recap: 'Deleting it cannot be undone.'})).toBe(true);
        expect(isUnattendedIrreversibleAsk({ask: vegaAsk, blocked: true})).toBe(false);
        expect(isUnattendedIrreversibleAsk({ask: 'Delete the unused helper file?', blocked: false})).toBe(false);
        expect(isUnattendedIrreversibleAsk({ask: 'Merge #20603 now?', blocked: false})).toBe(false);
        expect(isUnattendedIrreversibleAsk({ask: 'Open the PR now?', recap: 'The scratch files were permanently deleted.'})).toBe(false);
        expect(isUnattendedIrreversibleAsk({ask: 'Which fix first?', recap: 'Three findings are confirmed. Nothing was permanently deleted.'})).toBe(false);
        expect(isUnattendedIrreversibleAsk(null)).toBe(false);
    });
});

/**
 * @summary Distinguishes a completed visible/headed-run stop followed by a headless continuation commitment
 * from pending work, mere intention to switch, or permission requests to continue testing.
 */
test.describe('deferencePhraseMatch completed headed-run stop confirmation carve', () => {
    const
        completedStop       = '**All my headed runs are stopped.** I’ll use headless testing exclusively unless you explicitly request otherwise.',
        completedScreenStop = completedStop.replace('headed runs', 'headed runs on your screen'),
        pendingControl      = 'The fix is authorized. I’ll stop here unless you tell me to apply it.';

    test('completed headed-run stop variants pass in autonomous and dialogue modes', () => {
        for (const text of [
            completedStop,
            completedScreenStop,
            'I have stopped all my headed runs. I’ll use headless testing exclusively unless you explicitly request otherwise.',
            'I stopped all headed browser tests and will stick to headless mode unless you explicitly request otherwise.',
            'All visible Playwright windows have been closed. Running headless exclusively unless you ask for headed runs.',
            '- All my headed runs are stopped\n- I’ll use headless testing exclusively unless you explicitly request otherwise'
        ]) {
            expect(detectDeferencePhrase(text, {operatorInLoop: false}), `autonomous: ${text}`).toBeNull();
            expect(detectDeferencePhrase(text, {operatorInLoop: true}), `dialogue: ${text}`).toBeNull();
        }
    });

    test('pending work still fires alone and when appended in the same or following paragraph', () => {
        for (const [label, text, expected] of [
            ['standalone pending control', pendingControl, 'unless you'],
            ['appended in same paragraph', `${completedStop} ${pendingControl}`, 'unless you'],
            ['appended in following paragraph', `${completedStop}\n\n${pendingControl}`, 'unless you'],
            ['same-sentence comma-joined pending stop', `${completedStop.slice(0, -1)}, and I’ll stop here unless you tell me to apply it.`, 'unless you'],
            ['distinct phrase appended in same paragraph proves later clause fired', `${completedStop} Want me to apply the fix?`, 'want me to'],
            ['distinct phrase appended in following paragraph proves later clause fired', `${completedStop}\n\nI’ll apply it next — your call.`, 'your call']
        ]) {
            expect(detectDeferencePhrase(text, {operatorInLoop: false}), `autonomous: ${label}`).toBe(expected);
            expect(detectDeferencePhrase(text, {operatorInLoop: true}), `dialogue: ${label}`).toBe(expected);
        }
    });

    test('mere intention, negated stop, blanket testing, or permission requests stay blocked', () => {
        for (const [label, text, expected] of [
            ['mere intention to switch without completed stop', 'I’ll switch to headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['planned stop is not completed (I will)', 'I’ll stop all headed runs and use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['planned stop is not completed (my plan)', 'My plan is to stop all headed runs and use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['conditional future Once clause is not completed', 'Once all my headed runs are stopped, I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['conditional future After clause is not completed', 'After I have stopped my headed runs, I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['conditional future When clause is not completed', 'When all my headed runs are stopped, I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['conditional If clause is not completed', 'If all my headed runs are stopped, I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['unanswered question Have I stopped is not an asserted stop', 'Have I stopped all my headed runs? I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['unanswered question Are all stopped is not an asserted stop', 'Are all my headed runs stopped? I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['declarative question mark is not an asserted stop', 'All my headed runs are stopped? I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['negated stop does not carve', 'My headed runs are not stopped yet. I’ll use headless testing exclusively unless you explicitly request otherwise.', 'unless you'],
            ['contracted negated stop does not carve', "My headed runs aren't stopped yet. I’ll use headless testing exclusively unless you explicitly request otherwise.", 'unless you'],
            ['blanket testing without headless commitment', '**All my headed runs are stopped.** I’ll keep testing unless you explicitly request otherwise.', 'unless you'],
            ['stopped headed runs followed by current-turn stop', '**All my headed runs are stopped.** I’ll stop here unless you explicitly request otherwise.', 'unless you'],
            ['permission request to continue testing (want me to)', '**All my headed runs are stopped.** I’ll keep working — want me to continue headless testing?', 'want me to'],
            ['permission request to continue testing (would you like me to)', '**All my headed runs are stopped.** I’d continue headlessly — would you like me to run the suite?', 'would you like me to']
        ]) {
            expect(detectDeferencePhrase(text, {operatorInLoop: false}), `autonomous: ${label}`).toBe(expected);
            expect(detectDeferencePhrase(text, {operatorInLoop: true}), `dialogue: ${label}`).toBe(expected);
        }
    });
});
