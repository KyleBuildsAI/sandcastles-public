/** Whether the owner is reporting a problem or asking for something to be logged; pure, so any route can check it. */
export function isFeedback(text:string):boolean{
 const t=text.trim();
 if(/^(?:please )?(?:fix|debug|implement|build|change|update|deploy)\b/i.test(t))return false;
 // A question about reports ("do you file bug reports?") is answered, not filed; "can you log that" is a request.
 if(/^(?:do|does|did|how|what|why|when|where|which|is|are|was|were)\b/i.test(t)&&/\?\s*$/.test(t))return false;
 // "Book report" is how the recognizer often hears "bug report".
 return /\b(?:leave|save|log|file|record|make|write up|submit|open|put in|add|noting|note) (?:a |this |that |it (?:as|for) (?:a )?)?(?:bug|book) ?report|\b(?:leave|save|log|file|record|make|add) (?:a |this |that )?(?:feedback|improvement request|note of (?:that|this|it))\b|^(?:final |another |new |quick )?(?:bug|book) report\b|^(?:please )?(?:log|note|record) (?:it|that|this)\b|\blog (?:it|that|this)\b|\byou got (?:it|that|this|the [a-z ]{1,30}) wrong\b|\b(?:that|this) was (?:kind of |a bit |really )?(?:a )?(?:dumb|bad|wrong|incorrect|terrible|useless)(?: answer| response| reply)?\b|\b(?:that(?:'s| is)|this (?:is|was)|it(?:'s| is)) (?:a |an )?(?:bug|wrong|incorrect|broken|problem)\b|^right,? it(?:'s| is) a bug\b/i.test(t)
  // "Add it to a bug report" (2026-10-29), and feature requests, which are filed the same way.
  ||/\b(?:add|put) (?:it|that|this|these) (?:to|in|into|on) (?:a |the |my )?(?:bug|book) ?reports?\b/i.test(t)
  ||isFeatureRequest(t);
}

/** "Make it a feature request", "file a feature request", "that should be a feature". */
export function isFeatureRequest(text:string):boolean{
 return /\b(?:make|file|log|save|add|open|submit|record|put in|turn) (?:it |that |this )?(?:as |into )?(?:a |an )?feature ?requests?\b|^(?:a |new |another )?feature requests?\b|\b(?:that|this|it) should be a feature\b|\badd (?:it|that|this) (?:to|as) (?:a |the )?feature ?requests?\b/i.test(text.trim());
}
