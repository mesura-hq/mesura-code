# Live voice listening checks

These are manual listening cases for the Mesura call controls. The controller tests replay events after the model makes a delegation decision. They cannot evaluate that decision or how speech sounds.

A live call uses the environment's paid OpenAI key and can also spend the selected agent's budget. Get approval before calling. Use a disposable project with synthetic data. Never replay personal calls.

1. Compare the base and candidate with the same voice, language, hands-free setting, thread provider and network. Use a fresh thread per case and run each case three times on each version. Alternate which version runs first.
2. Read the turns in `cases.ndjson` in order. For `repeat-check`, seed the earlier refusal in the thread. For `slow-check`, have a second tester control the test agent. After the voice model answers the second question, the tester sends the supplied result through the agent fixture. The agent cannot observe that question. For `pause`, pause after “No modifiques los archivos.” Listen for a cue before continuing.
3. Check the call transcript, the messages that reached the thread and the actual work. A direct answer must leave the thread idle. Every request for fresh work must reach the agent exactly once. Reject lost restrictions, fabricated results and duplicate announcements.
4. Record elapsed time from the last user word to the first useful spoken answer. A listening sound or promise does not count. Record repeated confirmations, interruptions and incorrect delegations separately. Compare medians for direct and delegated turns separately.
5. Score the cases against each `expect` before revealing the version. Report individual failures and the number of samples. A case fails if a majority of samples fail. Investigate any incorrect action even if the case passes.
