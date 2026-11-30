"""Read public TikTok metadata only; preserve exact follower counts and identity.

The hooks inspect the same public responses yt-dlp already uses for videos.
No login cookies, private APIs, or rounded display counts are accepted.
"""
import json
import re
import sys
from yt_dlp import YoutubeDL
from yt_dlp.extractor.tiktok import TikTokBaseIE

def integer(value):
    if isinstance(value, str) and value.isascii() and value.isdigit():
        value = int(value)
    return value if type(value) is int and 0 <= value <= 9007199254740991 else None

def normalize(value):
    return str(value or '').strip().lstrip('@').lower()

def profile_from_item(item, expected_handle):
    if not isinstance(item, dict):
        return None
    author = item.get('author')
    if not isinstance(author, dict):
        return None
    handle = author.get('uniqueId') or author.get('unique_id')
    if normalize(handle) != normalize(expected_handle):
        return None
    stats = item.get('authorStats') or item.get('authorStatsV2') or author
    count = integer(stats.get('followerCount', stats.get('follower_count')))
    account_id = str(author.get('id') or author.get('uid') or '')
    if count is None or not re.fullmatch(r'\d{5,30}', account_id):
        return None
    return {'handle': normalize(handle), 'count': count, 'accountId': account_id,
            'source': 'tiktok-public-profile'}

def profile_from_page(data, expected_handle):
    detail = data.get('webapp.user-detail') if isinstance(data, dict) else None
    if not isinstance(detail, dict):
        return None
    info = detail.get('userInfo')
    if not isinstance(info, dict):
        return None
    return profile_from_item({'author': info.get('user'),
                              'authorStats': info.get('statsV2') or info.get('stats')}, expected_handle)

def read(url, handle, limit):
    found = []
    def remember(profile):
        if profile:
            found.append(profile)
    original_web = TikTokBaseIE._parse_aweme_video_web
    original_app = TikTokBaseIE._parse_aweme_video_app
    original_universal = TikTokBaseIE._get_universal_data
    def web(self, data, *args, **kwargs):
        remember(profile_from_item(data, handle))
        return original_web(self, data, *args, **kwargs)
    def app(self, data, *args, **kwargs):
        remember(profile_from_item(data, handle))
        return original_app(self, data, *args, **kwargs)
    def universal(self, *args, **kwargs):
        data = original_universal(self, *args, **kwargs)
        remember(profile_from_page(data, handle))
        return data
    TikTokBaseIE._parse_aweme_video_web = web
    TikTokBaseIE._parse_aweme_video_app = app
    TikTokBaseIE._get_universal_data = universal
    class Quiet:
        def debug(self, *args): pass
        def warning(self, *args): pass
        def error(self, *args): pass
    try:
        with YoutubeDL({'quiet': True, 'no_warnings': True, 'skip_download': True,
                        'extract_flat': True, 'playlistend': limit, 'socket_timeout': 12,
                        'retries': 1, 'extractor_retries': 1, 'logger': Quiet()}) as reader:
            try:
                value = reader.extract_info(url, download=False)
                value = reader.sanitize_info(value)
                if not isinstance(value, dict):
                    raise ValueError('INVALID_PUBLIC_RESULT')
                if 'entries' not in value:
                    value = {'entries': [value]}
            except Exception:
                if not found:
                    raise
                value = {'entries': [], 'posts_unknown': True}
            if found:
                value['followerProfile'] = found[-1]
            return value
    finally:
        TikTokBaseIE._parse_aweme_video_web = original_web
        TikTokBaseIE._parse_aweme_video_app = original_app
        TikTokBaseIE._get_universal_data = original_universal

if __name__ == '__main__':
    try:
        target, expected, maximum = sys.argv[1], sys.argv[2], int(sys.argv[3])
        if not re.fullmatch(r'[a-zA-Z0-9._]{2,64}', expected) or not 1 <= maximum <= 500:
            raise ValueError('INVALID_PUBLIC_ARGUMENT')
        if not (re.fullmatch(r'tiktokuser:[a-zA-Z0-9_-]{10,200}', target) or
                re.fullmatch(r'https://www\.tiktok\.com/@[a-zA-Z0-9._]{2,64}(?:/video/\d{10,30})?', target)):
            raise ValueError('INVALID_PUBLIC_URL')
        print(json.dumps(read(target, expected, maximum), ensure_ascii=False))
    except Exception as error:
        # Handles, source payloads and credentials must never enter Actions logs.
        text = str(error).lower()
        code = ('private' if 'private' in text else 'not found' if any(v in text for v in ['not found', 'does not exist', 'not available']) else
                'timeout' if any(v in text for v in ['timeout', 'timed out']) else 'blocked' if any(v in text for v in ['blocked', 'captcha', '403', '429', 'secondary user id', 'ssl']) else 'extractor error')
        print('public source '+code, file=sys.stderr)
        sys.exit(1)
