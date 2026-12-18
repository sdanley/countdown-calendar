"""Optional browser integration checks: python3 test/browser.py (requires Playwright and Chrome)."""
import functools
import http.server
import json
import os
import threading
import urllib.parse
from datetime import datetime, timezone

from playwright.sync_api import sync_playwright


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(
    ('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT)
)
threading.Thread(target=server.serve_forever, daemon=True).start()

event = {
    'id': 'birthday', 'summary': 'Birthday',
    'start': {'date': '1964-04-10'}, 'end': {'date': '1964-04-11'},
    'recurrence': ['RRULE:FREQ=YEARLY'],
    'extendedProperties': {'private': {
        'cdStyle': json.dumps({'milestones': '65, 67', 'format': 'days'}),
        'cdTracked': '1',
    }},
}
holiday_id = 'en.usa#holiday@group.v.calendar.google.com'
state = {'fail_patch': False, 'fail_master': False, 'unauthorized': False, 'account': 'c1', 'mode': '', 'calls': []}
errors = []


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'),
            args=['--no-sandbox'],
        )
        page = browser.new_page(service_workers='block', viewport={'width': 390, 'height': 850}, timezone_id='UTC')
        page.on('pageerror', lambda error: errors.append(str(error)))

        def route(request):
            url = urllib.parse.urlparse(request.request.url)
            if 'gsi/client' in url.path:
                return request.fulfill(body='', content_type='text/javascript')
            query = urllib.parse.parse_qs(url.query)
            if state['unauthorized']:
                return request.fulfill(status=401, body='expired')
            if url.path.endswith('/calendarList/primary'):
                state['calls'].append(('verify-account', request.request.headers['authorization']))
                return request.fulfill(json={'id': state.get('renewal_account', state['account'])})
            if '/people/me/connections' in url.path:
                state['calls'].append(('contacts', query.get('pageToken')))
                if 'pageToken' not in query:
                    return request.fulfill(json={'connections': [{
                        'resourceName': 'people/1', 'names': [{'displayName': 'Contact One'}],
                        'birthdays': [{'date': {'year': 1990, 'month': 5, 'day': 3}}],
                    }], 'nextPageToken': 'next-contact'})
                return request.fulfill(json={'connections': [{
                    'resourceName': 'people/2', 'names': [{'displayName': 'Contact Two'}],
                    'birthdays': [{'date': {'month': 7, 'day': 2}}],
                }]})
            if 'calendarList' in url.path:
                state['calls'].append(('calendarList', query.get('pageToken')))
                if 'pageToken' not in query:
                    return request.fulfill(json={
                        'items': [{'id': 'c1', 'summary': 'Countdown', 'accessRole': 'owner', 'primary': state['account'] == 'c1'}],
                        'nextPageToken': 'next',
                    })
                return request.fulfill(json={
                    'items': [
                        {'id': 'c2', 'summary': 'Other', 'accessRole': 'owner', 'primary': state['account'] == 'c2'},
                        {'id': 'shared', 'summary': 'Shared', 'accessRole': 'reader'},
                        {'id': holiday_id, 'summary': 'Holidays', 'accessRole': 'reader'},
                    ],
                })
            if request.request.method == 'POST' and url.path.endswith('/move'):
                state['calls'].append(('move', url.path))
                return request.fulfill(json={'id': 'moved-id'})
            if request.request.method == 'PATCH':
                state['calls'].append(('patch', url.path, json.loads(request.request.post_data)))
                if state.pop('expire_patch_once', False):
                    return request.fulfill(status=401, body='expired')
                if state['fail_patch']:
                    return request.fulfill(status=500, body='save failed')
                event.update(json.loads(request.request.post_data))
                return request.fulfill(json=event)
            if state['mode'].startswith('missing-master') and url.path.endswith('/events/birthday'):
                state['calls'].append(('series', url.path))
                if state['mode'] == 'missing-master-404':
                    return request.fulfill(status=404, body='series not found')
                if state['mode'] == 'missing-master-500':
                    return request.fulfill(status=500, body='series request failed')
                if state['mode'] == 'missing-master-401':
                    return request.fulfill(status=401, body='expired')
                return request.fulfill(json=event)
            cal_id = urllib.parse.unquote(url.path.split('/calendars/')[1].split('/events')[0])
            state['calls'].append(('events', cal_id, query))
            if state['fail_master'] and query.get('singleEvents') == ['false']:
                return request.fulfill(status=500, body='master list failed')
            if state['mode'].startswith('missing-master'):
                ordinary = {'id': 'ordinary', 'summary': 'Ordinary event',
                            'start': {'date': '2030-01-01'}, 'end': {'date': '2030-01-02'}}
                instance = {**event, 'id': 'birthday_instance', 'recurringEventId': 'birthday',
                            'start': {'date': '2027-04-10'}, 'end': {'date': '2027-04-11'}}
                instance.pop('recurrence')
                second = {**instance, 'id': 'birthday_instance_2', 'start': {'date': '2028-04-10'}}
                return request.fulfill(json={'items': [ordinary, instance, second] if query.get('singleEvents') == ['true'] else [ordinary]})
            if cal_id == 'shared':
                shared = {'id': 'shared1', 'summary': 'Shared event', 'start': {'date': '2035-01-01'}, 'end': {'date': '2035-01-02'}}
                return request.fulfill(json={'items': [shared]})
            if cal_id == holiday_id:
                return request.fulfill(json={'items': []})
            if state['mode'] == 'timeline':
                timed = [
                    {'id': 'a', 'summary': 'First event', 'start': {'dateTime': '2028-01-15T12:00:03Z'}, 'end': {'dateTime': '2028-01-15T13:00:03Z'}},
                    {'id': 'b', 'summary': 'Second event', 'start': {'dateTime': '2028-01-15T12:00:20Z'}, 'end': {'dateTime': '2028-01-15T13:00:20Z'}},
                ]
                return request.fulfill(json={'items': timed})
            if state['mode'] == 'timed-series':
                master = {'id': 'series', 'summary': 'Timed series',
                          'start': {'dateTime': '2028-01-15T10:00:00Z'}, 'end': {'dateTime': '2028-01-15T11:00:00Z'},
                          'recurrence': ['RRULE:FREQ=DAILY']}
                instance = {**master, 'id': 'instance', 'recurringEventId': 'series',
                            'start': {'dateTime': '2028-01-16T10:00:00Z'}, 'end': {'dateTime': '2028-01-16T11:00:00Z'}}
                instance.pop('recurrence')
                return request.fulfill(json={'items': [instance if query.get('singleEvents') == ['true'] else master]})
            selected = event if cal_id == 'c1' else {
                **event, 'summary': 'Other account event',
            }
            if query.get('singleEvents') == ['true']:
                instance = {**selected, 'id': 'birthday_instance', 'recurringEventId': 'birthday',
                            'start': {'date': '2027-04-10'}, 'end': {'date': '2027-04-11'}}
                instance.pop('recurrence')
                return request.fulfill(json={'items': [instance]})
            return request.fulfill(json={'items': [selected]})

        page.route('**/*', lambda request: route(request) if 'google' in request.request.url else request.continue_())
        page.add_init_script("""
            if (!sessionStorage.getItem('test.started')) {
              localStorage.setItem('cd.settings', JSON.stringify({clientId:'x',tag:'countdown',
                calendars:{c1:'all',c2:'off'},maxPast:'',maxFuture:2000}));
              sessionStorage.setItem('cd.token', JSON.stringify({value:'t',expires:Date.now()+3600000}));
              sessionStorage.setItem('test.started', '1');
            }
            window.authRequests = [];
            window.google={accounts:{oauth2:{initTokenClient:config=>({
              requestAccessToken(options) {
                window.authRequests.push({hint:config.hint,prompt:options.prompt});
                setTimeout(() => window.blockPopup
                  ? config.error_callback({type:'popup_failed_to_open'})
                  : config.callback({access_token:'renewed',expires_in:3600,scope:config.scope}), 0);
              }
            }),revoke(){}}}};
        """)
        state['mode'] = 'missing-master'
        page.goto(f'http://127.0.0.1:{server.server_port}/')
        page.locator('.card', has_text='age 65').wait_for()
        assert page.locator('.card', has_text='Ordinary event').count() == 1
        assert len([c for c in state['calls'] if c[0] == 'series']) == 1
        assert page.locator('.card', has_text='Birthday').filter(has_not_text='age').count() == 1

        page.evaluate("""() => {
          const settings = JSON.parse(localStorage.getItem('cd.settings'));
          settings.offlineCache = true;
          localStorage.setItem('cd.settings', JSON.stringify(settings));
          localStorage.setItem('cd.offline', JSON.stringify({c1:{events:[],calendars:[],at:1}}));
        }""")
        for mode, error in [('missing-master-404', '404'), ('missing-master-500', '500')]:
            state['mode'] = mode
            state['calls'].clear()
            page.reload()
            page.locator('.card', has_text='Ordinary event').wait_for()
            page.wait_for_function("document.querySelector('#status').textContent.includes('recurring series was not shown')")
            assert error in page.inner_text('#status')
            assert page.locator('.card', has_text='Birthday').count() == 0
            assert len([c for c in state['calls'] if c[0] == 'series']) == 1
            assert json.loads(page.evaluate("localStorage.getItem('cd.offline')"))['c1']['at'] == 1
        state['mode'] = 'missing-master-401'
        page.reload()
        page.wait_for_function("document.querySelector('#status').textContent.includes('sign in again')")
        assert page.is_visible('#signin') and page.locator('.card').count() == 0
        assert json.loads(page.evaluate("localStorage.getItem('cd.offline')"))['c1']['at'] == 1
        page.evaluate("""() => {
          const settings = JSON.parse(localStorage.getItem('cd.settings'));
          settings.offlineCache = false;
          localStorage.setItem('cd.settings', JSON.stringify(settings));
          localStorage.removeItem('cd.offline');
          sessionStorage.setItem('cd.token', JSON.stringify({value:'t',expires:Date.now()+3600000}));
        }""")
        state['mode'] = ''
        state['calls'].clear()
        page.reload()
        page.locator('.card', has_text='age 65').wait_for()
        assert ('calendarList', ['next']) in state['calls']
        parent = page.locator('.card', has_text='Birthday').filter(has_not_text='age').first
        parent.locator('.edit').click()
        assert not page.is_visible('#edRoNote')
        assert not page.is_visible('#edYearlyRow')
        assert not page.is_visible('#edMilestoneFormatRow')
        assert page.input_value('#edFormat') == 'days'
        page.select_option('#edFormat', 'parts')
        page.select_option('#edCornerstone', 'weeks')
        page.locator('#edUnitButtons input[value=hours]').uncheck()
        page.locator('#edUnitButtons input[value=minutes]').uncheck()
        assert 'weeks' in page.inner_text('#edPartsPreview')
        page.click('#edSave')
        page.wait_for_timeout(300)
        assert 'weeks' in page.locator('.card', has_text='age 65').locator('.big').inner_text()
        page.locator('.card', has_text='age 65').locator('.edit').click()
        page.check('#edMilestoneFormat')
        page.select_option('#edCornerstone', 'days')
        page.click('#edSave')
        page.wait_for_timeout(300)
        assert 'days' in page.locator('.card', has_text='age 65').locator('.big').inner_text()
        assert 'weeks' in page.locator('.card', has_text='age 67').locator('.big').inner_text()
        saved = json.loads(event['extendedProperties']['private']['cdStyle'])
        assert saved['dateParts']['cornerstone'] == 'weeks'
        assert saved['milestoneFormats']['65']['dateParts']['cornerstone'] == 'days'
        page.locator('.card', has_text='age 65').locator('.edit').click()
        page.uncheck('#edMilestoneFormat')
        assert 'weeks' in page.inner_text('#edPartsPreview')
        page.click('#editorForm [value=cancel]')
        page.locator('.card', has_text='age 65').locator('.edit').click()
        page.click('#edReset')
        page.wait_for_timeout(300)
        saved = json.loads(event['extendedProperties']['private']['cdStyle'])
        assert saved['dateParts']['cornerstone'] == 'weeks' and '65' not in saved['milestoneFormats']
        page.locator('.card', has_text='age 65').locator('.edit').click()
        page.check('#edMilestoneFormat')
        page.select_option('#edCornerstone', 'days')
        page.click('#edSave')
        page.wait_for_timeout(300)

        state['fail_patch'] = True
        card = page.locator('.card', has_text='age 65')
        card.locator('.pin').click()
        page.wait_for_timeout(200)
        assert card.locator('.pin').get_attribute('title').startswith('Pin to top')
        assert 'Could not save pin' in page.inner_text('#status')
        card.locator('.hide').click()
        page.wait_for_timeout(200)
        assert page.locator('.card', has_text='age 65').count() == 1
        assert not page.is_visible('#toast')
        state['fail_patch'] = False

        page.click('#settingsBtn')
        assert page.locator('#settings details[open]').count() == 0
        page.get_by_text('Calendars', exact=True).click()
        assert 'Other' in page.inner_text('#calList')
        page.get_by_text('Countdown format', exact=True).click()
        page.select_option('#defaultFormat', 'parts')
        page.select_option('#defaultCornerstone', 'months')
        assert 'All-day example:' in page.inner_text('#defaultPartsPreview')
        assert 'Timed example:' in page.inner_text('#defaultPartsPreview')
        assert 'months' in page.inner_text('#defaultPartsPreview')
        page.locator('#defaultUnitButtons input[value=seconds]').check()
        assert 'seconds' in page.inner_text('#defaultPartsPreview')
        page.select_option('#defaultFormat', 'wd')
        assert 'All-day example: 58 weeks, 3 days' in page.inner_text('#defaultPartsPreview')
        assert not page.is_visible('#defaultParts')
        page.select_option('#defaultFormat', 'md')
        page.get_by_text('Offline storage', exact=True).click()
        page.check('#offlineCache')
        page.click('#saveSettings')
        page.wait_for_timeout(400)
        saved_settings = json.loads(page.evaluate("localStorage.getItem('cd.settings')"))
        assert saved_settings['defaultFormat'] == {
            'format': 'md', 'dateParts': {'cornerstone': 'months', 'units': ['months', 'days']},
        }
        assert json.loads(page.evaluate("localStorage.getItem('cd.offline')"))['c1']['events']
        page.locator('.card', has_text='Birthday').filter(has_not_text='age').first.locator('.edit').click()
        assert page.input_value('#edFormat') == 'parts'
        page.select_option('#edFormat', 'inherit')
        page.click('#edSave')
        page.wait_for_timeout(300)
        assert 'months' in page.locator('.card', has_text='Birthday').filter(has_not_text='age').first.locator('.big').inner_text()
        assert 'days' in page.locator('.card', has_text='age 65').locator('.big').inner_text()
        milestone = page.locator('.card', has_text='age 65')
        milestone.locator('.edit').click()
        page.select_option('#edFormat', 'ymd')
        assert 'years' in page.inner_text('#edPartsPreview')
        assert 'months' in page.inner_text('#edPartsPreview')
        assert not page.is_visible('#edParts')
        page.click('#edSave')
        milestone.locator('.big').filter(has_text='years').wait_for()
        milestone.locator('.edit').click()
        assert page.input_value('#edFormat') == 'ymd'
        page.click('#editorForm [value=cancel]')
        assert 'months' in page.locator('.card', has_text='age 67').locator('.big').inner_text()
        page.locator('.card-main').first.focus()
        page.keyboard.press('Enter')
        assert page.is_visible('#detail')
        page.click('#detClose')

        state['fail_master'] = True
        page.locator('.view-menu summary').click()
        page.click('#refresh')
        page.wait_for_function("document.querySelector('#status').textContent.includes('master list failed')")
        assert page.locator('.card', has_text='Birthday').count() > 0
        page.click('#holBtn')
        page.wait_for_function("document.querySelector('#holList').textContent.includes('Could not check')")
        assert page.is_disabled('#holAdd')
        page.click('#holCancel')
        state['fail_master'] = False

        # A refresh started before sign-out must not restore the previous account's cards.
        page.evaluate("""() => {
          const fetchOriginal = window.fetch;
          window.fetch = async (...args) => {
            const response = await fetchOriginal(...args);
            if (String(args[0]).includes('singleEvents=true')) {
              await new Promise(resolve => { window.resumeRefresh = resolve; });
            }
            return response;
          };
        }""")
        page.click('#refresh')
        page.wait_for_function('window.resumeRefresh !== undefined')
        page.click('#signout')
        page.evaluate('window.resumeRefresh()')
        page.wait_for_timeout(300)
        assert page.locator('.card').count() == 0
        page.click('#settingsBtn')
        assert 'Sign in to load calendars' in page.inner_text('#calList')
        page.click('#settingsForm [value=cancel]')
        page.once('dialog', lambda dialog: dialog.accept())
        page.click('#offlineView')
        assert page.locator('.card', has_text='Birthday').count() > 0

        # Corrupt cache is reported without erasing it or preventing startup.
        saved_offline = page.evaluate("localStorage.getItem('cd.offline')")
        page.evaluate("localStorage.setItem('cd.offline', '{')")
        page.reload()
        page.wait_for_function("document.querySelector('#status').textContent.includes('Could not read offline cards')")
        assert page.evaluate("localStorage.getItem('cd.offline')") == '{'

        # Switching accounts never auto-displays the first account's offline data.
        state['account'] = 'c2'
        page.evaluate("""saved => {
          localStorage.setItem('cd.offline', saved);
          const settings = JSON.parse(localStorage.getItem('cd.settings'));
          settings.calendars = {c1:'off', c2:'all', shared:'all',
            'en.usa#holiday@group.v.calendar.google.com':'all'};
          settings.contacts = true;
          settings.localAccounts = {
            c1: {'shared|shared1': {cdStyle: JSON.stringify({name:'Account one style'})}},
            c2: {'shared|shared1': {cdStyle: JSON.stringify({name:'Account two style'})}}
          };
          localStorage.setItem('cd.settings', JSON.stringify(settings));
          sessionStorage.setItem('cd.token', JSON.stringify({value:'new',expires:Date.now()+3600000}));
        }""", saved_offline)
        state['calls'].clear()
        page.reload()
        page.locator('.card', has_text='Other account event').first.wait_for()
        assert not any(name.startswith('Birthday') for name in page.locator('.card .name').all_inner_texts())
        assert page.locator('.card', has_text='Contact One').count() == 1
        assert page.locator('.card', has_text='Contact Two').count() == 1
        assert ('contacts', ['next-contact']) in state['calls']
        assert page.locator('.card', has_text='Account two style').count() == 1
        assert page.locator('.card', has_text='Account one style').count() == 0
        page.locator('.card', has_text='Account two style').locator('.pin').click()
        page.wait_for_timeout(200)
        page.locator('.card', has_text='Account two style').locator('.edit').click()
        assert page.is_visible('#edRoNote') and page.is_disabled('#edSummary')
        assert not page.is_visible('#edDelete')
        page.click('#editorForm [value=cancel]')
        local_accounts = json.loads(page.evaluate("localStorage.getItem('cd.settings')"))['localAccounts']
        assert not json.loads(local_accounts['c1']['shared|shared1']['cdStyle']).get('pinned')
        assert json.loads(local_accounts['c2']['shared|shared1']['cdStyle'])['pinned']
        for cal_id, max_days in [(holiday_id, 365), ('shared', 2000)]:
            query = next(c[2] for c in state['calls'] if c[0] == 'events' and c[1] == cal_id and c[2].get('singleEvents') == ['true'])
            start = datetime.fromisoformat(query['timeMin'][0].replace('Z', '+00:00'))
            end = datetime.fromisoformat(query['timeMax'][0].replace('Z', '+00:00'))
            assert round((end - start).total_seconds() / 86400) == max_days + (30 if cal_id == holiday_id else 3650)
        assert set(json.loads(page.evaluate("localStorage.getItem('cd.offline')"))) == {'c1', 'c2'}

        page.click('#settingsBtn')
        page.locator('#settings details', has_text='Backup').locator('summary').click()
        with page.expect_download() as downloaded:
            page.click('#exportBtn')
        with open(downloaded.value.path(), encoding='utf-8') as backup_file:
            backup = json.load(backup_file)
        assert not ({'local', 'localAccounts', 'offlineCache'} & set(backup['settings']))
        assert backup['settings']['defaultFormat']['format'] == 'md'
        assert 'cards' not in backup
        page.check('#exportCards')
        with page.expect_download() as downloaded_cards:
            page.click('#exportBtn')
        with open(downloaded_cards.value.path(), encoding='utf-8') as backup_file:
            cards_backup = json.load(backup_file)
        assert any(card['calId'] == 'shared' for card in cards_backup['cards'])
        assert 'localAccounts' not in cards_backup['settings']
        old_backup = {'app': 'countdown-calendar', 'settings': {
            'clientId': 'x', 'calendars': {'c2': 'all', 'shared': 'all'}, 'offlineCache': False,
            'localAccounts': {'c1': {'old': {'cdStyle': '{}'}}},
            'defaultFormat': backup['settings']['defaultFormat'],
        }}
        page.locator('#importFile').set_input_files({
            'name': 'old.json', 'mimeType': 'application/json',
            'buffer': json.dumps(old_backup).encode(),
        })
        page.wait_for_function("document.querySelector('#ioMsg').textContent.includes('Imported settings')")
        imported = json.loads(page.evaluate("localStorage.getItem('cd.settings')"))
        assert page.input_value('#defaultFormat') == 'md'
        assert imported['offlineCache'] and 'old' in imported['localAccounts']['c1']
        assert 'shared|shared1' in imported['localAccounts']['c1']
        assert 'shared|shared1' in imported['localAccounts']['c2']
        invalid_backup = {'app': 'countdown-calendar', 'settings': {'calendars': 'invalid'}}
        page.locator('#importFile').set_input_files({
            'name': 'bad.json', 'mimeType': 'application/json',
            'buffer': json.dumps(invalid_backup).encode(),
        })
        page.wait_for_function("document.querySelector('#ioMsg').textContent.includes('Invalid settings')")
        assert json.loads(page.evaluate("localStorage.getItem('cd.settings')")) == imported
        page.click('#settingsForm [value=cancel]')
        page.wait_for_timeout(300)

        state['unauthorized'] = True
        page.locator('.view-menu summary').click()
        page.click('#refresh')
        page.wait_for_function("document.querySelector('#status').textContent.includes('sign in again')")
        assert page.is_visible('#signin')
        assert page.locator('.card', has_text='Other account event').count() > 0

        # A partial move uses the returned ID on retry and never performs a second move.
        state.update({'unauthorized': False, 'account': 'c1', 'fail_patch': True})
        page.evaluate("""() => {
          const settings = JSON.parse(localStorage.getItem('cd.settings'));
          settings.calendars = {c1:'all',c2:'all'};
          settings.contacts = false;
          localStorage.setItem('cd.settings', JSON.stringify(settings));
          sessionStorage.setItem('cd.token', JSON.stringify({value:'t',expires:Date.now()+3600000}));
        }""")
        page.reload()
        page.locator('.card', has_text='Birthday').first.wait_for()
        page.locator('.card', has_text='Birthday').filter(has_not_text='age').first.locator('.edit').click()
        page.select_option('#edCal', 'c2')
        state['calls'].clear()
        page.click('#edSave')
        page.wait_for_function("document.querySelector('#edError').textContent.includes('event was moved')")
        assert [c[0] for c in state['calls']].count('move') == 1
        assert '/calendars/c2/events/moved-id' in [c[1] for c in state['calls'] if c[0] == 'patch'][0]
        state['fail_patch'] = False
        page.click('#edSave')
        page.wait_for_timeout(300)
        assert [c[0] for c in state['calls']].count('move') == 1
        assert all('/calendars/c2/events/moved-id' in c[1] for c in state['calls'] if c[0] == 'patch')

        # Time can reorder cards without changing their count: title, value and action stay together.
        state.update({'account': 'c1', 'mode': 'timeline'})
        page.clock.install(time=datetime(2028, 1, 15, 12, 0, tzinfo=timezone.utc))
        page.evaluate("""() => {
          const settings = JSON.parse(localStorage.getItem('cd.settings'));
          settings.calendars = {c1:'all'};
          localStorage.setItem('cd.settings', JSON.stringify(settings));
          sessionStorage.setItem('cd.token', JSON.stringify({value:'t',expires:Date.now()+3600000}));
        }""")
        page.reload()
        page.locator('.card', has_text='First event').wait_for()
        assert page.locator('.card').first.locator('.name').inner_text() == 'First event'
        page.clock.fast_forward(5000)
        assert page.locator('.card').first.locator('.name').inner_text() == 'Second event'
        assert page.locator('.card').nth(1).locator('.big').inner_text() == 'Started'
        page.locator('.card').first.locator('.card-main').click()
        assert page.inner_text('#detTitle') == 'Second event'
        page.click('#detClose')
        state['mode'] = 'timed-series'
        state['calls'].clear()
        page.reload()
        page.locator('.card', has_text='Timed series').locator('.edit').click()
        assert page.input_value('#edDate') == '2028-01-15'
        page.fill('#edTime', '11:00')
        page.click('#edSave')
        page.wait_for_timeout(300)
        patch = next(c[2] for c in state['calls'] if c[0] == 'patch')
        assert patch['start']['dateTime'] == '2028-01-15T11:00:00.000Z'
        assert patch['end']['dateTime'] == '2028-01-15T12:00:00.000Z'

        # Save itself renews an expired token, without forced consent or a second click.
        page.clock.fast_forward(3601000)
        page.locator('.card', has_text='Timed series').locator('.edit').click()
        page.fill('#edSummary', 'Draft after expiry')
        state['calls'].clear()
        page.evaluate('window.blockPopup = true')
        page.click('#edSave')
        page.wait_for_function("document.querySelector('#edError').textContent.includes('popup')")
        assert page.input_value('#edSummary') == 'Draft after expiry'
        assert not any(c[0] == 'patch' for c in state['calls'])
        page.evaluate('window.blockPopup = false')
        state['renewal_account'] = 'c2'
        page.click('#edSave')
        page.wait_for_function("document.querySelector('#edError').textContent.includes('account that opened')")
        assert not any(c[0] == 'patch' for c in state['calls'])
        state.pop('renewal_account')
        state['calls'].clear()
        page.click('#edSave')
        page.locator('#editor').wait_for(state='hidden')
        assert page.evaluate('window.authRequests.at(-1)') == {'hint': 'c1', 'prompt': ''}
        operations = [c[0] for c in state['calls'] if c[0] in ('verify-account', 'patch')]
        assert operations == ['verify-account', 'patch']
        assert next(c[2]['summary'] for c in state['calls'] if c[0] == 'patch') == 'Draft after expiry'

        # A server-side 401 retries only the rejected request, not the entire save.
        page.locator('.card', has_text='Timed series').locator('.edit').click()
        page.fill('#edSummary', 'Draft after 401')
        state['calls'].clear()
        state['expire_patch_once'] = True
        page.click('#edSave')
        page.locator('#editor').wait_for(state='hidden')
        assert [c[0] for c in state['calls'] if c[0] in ('verify-account', 'patch')] == ['patch', 'verify-account', 'patch']
        assert not errors, errors

        # Activating a new app-shell version preserves caches owned by other apps.
        worker_context = browser.new_context()
        worker_context.route('**/gsi/client', lambda request: request.fulfill(body='', content_type='text/javascript'))
        worker_page = worker_context.new_page()
        worker_page.goto(f'http://127.0.0.1:{server.server_port}/README.md')
        worker_page.evaluate("async () => { await caches.open('another-app'); await caches.open('cd-shell-v2'); }")
        worker_page.goto(f'http://127.0.0.1:{server.server_port}/')
        worker_page.evaluate('navigator.serviceWorker.ready')
        worker_page.wait_for_function('navigator.serviceWorker.controller !== null')
        keys = worker_page.evaluate('caches.keys()')
        assert 'another-app' in keys and 'cd-shell-v2' not in keys and 'cd-shell-v6' in keys
        worker_context.set_offline(True)
        worker_page.reload()
        assert worker_page.locator('#settingsBtn').count() == 1
        worker_context.close()
        print('Browser checks passed: editor, pagination, account isolation, cache, failures, partial moves, keyboard, expiry, holidays, and live reordering')
        browser.close()


try:
    main()
finally:
    server.shutdown()
