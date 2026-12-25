export type BrowserCommand=
 | {operation:"navigate";url:string}
 | {operation:"read"|"links"|"stop"|"help"}
 | {operation:"scroll";direction:"up"|"down"}
 | {operation:"click";target:string}
 | {operation:"type";target:string;text:string}
 | {operation:"search";text:string};
export function browserCommand(value:string):BrowserCommand|null {
  let text=value.trim().replace(/^(?:hey\s+)?sandy[, ]+/i,"").replace(/^please\s+/i,"");
  const explicit=/^(?:in (?:your|the) browser[, ]+|browser[, :]+)/i.test(text);
  text=text.replace(/^(?:in (?:your|the) browser[, ]+|browser[, :]+)/i,"");
  if(/^(?:stop|close) (?:your |the |sandy's )?(?:browser|browser workspace)[.!]?$/i.test(text)||explicit&&/^stop[.!]?$/i.test(text))return {operation:"stop"};
  if(/^(?:read|show)(?: me)? (?:this|the current|your|the browser) page[.!]?$/i.test(text)||explicit&&/^read(?: the page)?[.!]?$/i.test(text))return {operation:"read"};
  if(/^(?:list|show|what are)(?: me)? (?:the |this page's )?(?:browser |page )?links[.!?]?$/i.test(text))return {operation:"links"};
  const scroll=text.match(/^scroll(?: (?:the |this )?(?:page|browser))? (up|down)[.!]?$/i);if(scroll)return {operation:"scroll",direction:scroll[1].toLowerCase() as "up"|"down"};
  const search=text.match(/^search (?:this|the current) (?:site|website|page) for (.+)$/i);if(search)return {operation:"search",text:search[1]};
  const type=text.match(/^type (.+?) into (?:the )?(.+?)[.!]?$/i);if(type)return {operation:"type",text:type[1].replace(/^["“']|["”']$/g,""),target:type[2]};
  const click=text.match(/^(?:click|follow) (?:the )?(?:link )?(.+?)[.!]?$/i);if(click)return {operation:"click",target:click[1]};
  const open=text.match(/^(?:open|browse to|go to|visit) (.+?)(?: in (?:your|the) browser)?$/i);
  if(open) {
    const target=open[1].replace(/\.$/,"");
    if(/^https:\/\/\S+$/i.test(target))return {operation:"navigate",url:target};
    if(/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?$/i.test(target))return {operation:"navigate",url:"https://"+target};
    const aliases:Record<string,string>={"home assistant":"https://www.home-assistant.io/","home assistant website":"https://www.home-assistant.io/","home assistant voice":"https://www.home-assistant.io/voice-pe/","home assistant voice setup":"https://www.home-assistant.io/voice-pe/","github":"https://github.com/","hugging face":"https://huggingface.co/","huggingface":"https://huggingface.co/","docker documentation":"https://docs.docker.com/"};
    const alias=aliases[target.toLowerCase()];if(alias)return {operation:"navigate",url:alias};
    if(/^link\s+/i.test(target))return {operation:"click",target:target.replace(/^link\s+/i,"")};
  }
  if(explicit||/^(?:what can (?:your|the) browser do|browser (?:help|commands)|how do i use (?:your|the) browser)[.!?]?$/i.test(text))return {operation:"help"};
  return null;
}
