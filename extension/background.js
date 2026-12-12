'use strict';

const GAME_URL = 'https://pokecatch-online.app/';

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: GAME_URL });
});
