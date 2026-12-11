// Generated from the project-management pack's Python hooks (operator-questions.py,
// promise-check.py) over their own test fixtures: what the port must reproduce.
export const GOLDEN = {
 "questions": [
  {
   "text": "Vuoi che proceda con il merge della PR 12?",
   "want": [
    {
     "qid": "q-175deba9",
     "q": "Vuoi che proceda con il merge della PR 12?"
    }
   ]
  },
  {
   "text": "Posso cancellare il worktree vecchio?",
   "want": [
    {
     "qid": "q-a0d1b9c3",
     "q": "Posso cancellare il worktree vecchio?"
    }
   ]
  },
  {
   "text": "Do you want me to merge PR 12 before the window?",
   "want": [
    {
     "qid": "q-76a166c0",
     "q": "Do you want me to merge PR 12 before the window?"
    }
   ]
  },
  {
   "text": "Should I discard the uncommitted edit in the primary checkout?",
   "want": [
    {
     "qid": "q-ccadd98a",
     "q": "Should I discard the uncommitted edit in the primary checkout?"
    }
   ]
  },
  {
   "text": "Hai tre strade. Quale preferisci?\nA) merge ora\nB) merge dopo la finestra\nC) chiudi la PR",
   "want": [
    {
     "qid": "q-b8ab4921",
     "q": "Hai tre strade. Quale preferisci? A) merge ora | B) merge dopo la finestra | C) chiudi la PR"
    }
   ]
  },
  {
   "text": "Choose one:\n1. rollback\n2. forward fix",
   "want": [
    {
     "qid": "q-0f17cadc",
     "q": "Choose one: 1. rollback | 2. forward fix"
    }
   ]
  },
  {
   "text": "Why is the test failing? Because the fixture leaks state.",
   "want": []
  },
  {
   "text": "Done. All 12 tests pass.",
   "want": []
  },
  {
   "text": "```\nDo you want this?\n```\nNo question outside the fence.",
   "want": []
  },
  {
   "text": "> Vuoi proceder? (quoted from the operator)\nOk.",
   "want": []
  },
  {
   "text": "- A) first item of a plain list\n- B) second item, no question anywhere\nDone.",
   "want": []
  },
  {
   "text": "",
   "want": []
  },
  {
   "text": "Cosa ne pensi?",
   "want": [
    {
     "qid": "q-9220ea1c",
     "q": "Cosa ne pensi?"
    }
   ]
  },
  {
   "text": "Che ne dici di procedere con la 2?",
   "want": [
    {
     "qid": "q-fcf49a5b",
     "q": "Che ne dici di procedere con la 2?"
    }
   ]
  },
  {
   "text": "Lo faccio?",
   "want": [
    {
     "qid": "q-d1dd2a45",
     "q": "Lo faccio?"
    }
   ]
  },
  {
   "text": "Should we merge now?",
   "want": [
    {
     "qid": "q-16419283",
     "q": "Should we merge now?"
    }
   ]
  },
  {
   "text": "Thoughts?",
   "want": [
    {
     "qid": "q-017170c2",
     "q": "Thoughts?"
    }
   ]
  },
  {
   "text": "Is that ok?",
   "want": [
    {
     "qid": "q-c966af96",
     "q": "Is that ok?"
    }
   ]
  },
  {
   "text": "Ok per te?",
   "want": [
    {
     "qid": "q-e18da80d",
     "q": "Ok per te?"
    }
   ]
  },
  {
   "text": "Va bene così?",
   "want": [
    {
     "qid": "q-955c47ca",
     "q": "Va bene così?"
    }
   ]
  },
  {
   "text": "Devo procedere con il merge?",
   "want": [
    {
     "qid": "q-246855af",
     "q": "Devo procedere con il merge?"
    }
   ]
  },
  {
   "text": "Why does the parser fail when you pass an empty list?",
   "want": []
  },
  {
   "text": "As you can see, what does this do?",
   "want": []
  },
  {
   "text": "Is there anything else you need?",
   "want": []
  },
  {
   "text": "Can you see why X fails?",
   "want": []
  },
  {
   "text": "Did you know the build takes 4 minutes?",
   "want": []
  },
  {
   "text": "Tutto va bene?",
   "want": []
  },
  {
   "text": "Quale preferisci?\nA) merge ora\nB) dopo la finestra",
   "want": [
    {
     "qid": "q-8a63da4c",
     "q": "Quale preferisci? A) merge ora | B) dopo la finestra"
    }
   ]
  }
 ],
 "promises": [
  {
   "text": "I will ask you after the 18:00Z acceptance.",
   "want": [
    {
     "qid": "p-dc7878ed",
     "key": "18:00Z",
     "text": "I will ask you after the 18:00Z acceptance."
    }
   ]
  },
  {
   "text": "By 12:30Z I will merge #1580 once the gate is green.",
   "want": [
    {
     "qid": "p-033e58a8",
     "key": "12:30Z",
     "text": "By 12:30Z I will merge #1580 once the gate is green."
    }
   ]
  },
  {
   "text": "I will tell you at the 14:00Z look-ahead.",
   "want": [
    {
     "qid": "p-061993f4",
     "key": "14:00Z",
     "text": "I will tell you at the 14:00Z look-ahead."
    }
   ]
  },
  {
   "text": "I will merge when the promote-merge run ends.",
   "want": [
    {
     "qid": "p-323ea4c5",
     "key": "when the promote-merge run ends",
     "text": "I will merge when the promote-merge run ends."
    }
   ]
  },
  {
   "text": "Ti chiedo dopo la finestra delle 18:00Z se procedere.",
   "want": [
    {
     "qid": "p-66cc2dd0",
     "key": "18:00Z",
     "text": "Ti chiedo dopo la finestra delle 18:00Z se procedere."
    }
   ]
  },
  {
   "text": "Done: the suite is green and all 12 tests pass.",
   "want": []
  },
  {
   "text": "I will keep the monitor armed.",
   "want": []
  },
  {
   "text": "The merge went in at 12:30Z.",
   "want": []
  },
  {
   "text": "```\nI will ask you after the 18:00Z acceptance.\n```",
   "want": []
  },
  {
   "text": "I will merge when the E1 options flip and the board is green.",
   "want": [
    {
     "qid": "p-1fd26eb5",
     "key": "when the E1 options flip and",
     "text": "I will merge when the E1 options flip and the board is green."
    }
   ]
  },
  {
   "text": "Merci. I will ask you after the 18:00Z acceptance whether to flip the E1 options.",
   "want": [
    {
     "qid": "p-ab38c25e",
     "key": "18:00Z",
     "text": "I will ask you after the 18:00Z acceptance whether to flip the E1 options."
    }
   ]
  }
 ]
} as const
