// Optional local test. Real React components and handlers, three separate cookie jars.
// Route every browser request in memory and never use a saved browser profile.
import {chromium} from 'playwright'
import {build} from 'esbuild'
import assert from 'node:assert/strict'
import {join} from 'node:path'

export async function phoneFlow({mom,dad,kid,call}) {
  const {outputFiles}=await build({
    stdin:{contents:`
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {PickupSettings, SchoolPickups} from './app/pepper/school-pickups'
      import styles from './app/pepper/pepper.module.css'
      createRoot(document.querySelector('#app')).render(
        <div className={styles.page}><main className={styles.shell}>
          {window.settings && <PickupSettings native canScan call={window.callPepper}
            source={{school_checks_available:false}} reload={async()=>{}} />}
          <SchoolPickups me={window.member} call={window.callPepper} visible onChanged={async()=>{}} />
        </main></div>)
    `,loader:'tsx',resolveDir:process.cwd()},
    bundle:true,write:false,outdir:'app',jsx:'automatic',loader:{'.module.css':'local-css'},
    external:['/pepper-eucalyptus.png'],
  })
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH})
  try{
    const view=async member=>{
      const page=await browser.newPage({viewport:{width:320,height:700},isMobile:true,hasTouch:true})
      page.setDefaultTimeout(5000)
      await page.exposeFunction('callPepper',({action,...data})=>call(member,action,data))
      await page.route('**/*',route=>route.request().url()==='https://pepper.invalid/'?
        route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div>'}):route.abort())
      await page.goto('https://pepper.invalid/')
      await page.evaluate(([id,settings])=>{window.member=id;window.settings=settings},[member.id,member.id===mom.id])
      await page.addStyleTag({content:outputFiles.find(f=>f.path.endsWith('.css')).text})
      await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text})
      return page
    }
    const fits=async page=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true)
    const capture=async (article,name)=>{
      if(process.env.PEPPER_PICKUP_SCREENSHOTS)await article.screenshot({path:join(process.env.PEPPER_PICKUP_SCREENSHOTS,name+'.png')})
    }
    const parent=await view(mom)
    await parent.getByText(/Automatic checks are off/).waitFor()
    assert.equal(await parent.getByRole('button',{name:'Allow automatic school checks'}).count(),0)
    await parent.getByRole('button',{name:'Enable iPhone alerts'}).waitFor()
    await parent.getByRole('button',{name:'Check school email'}).click()
    await parent.getByText(/School search finished/).waitFor()
    await parent.getByText('School change · Private review').waitFor()
    assert.match(await parent.getByText('Read original email').getAttribute('href'),/^https:\/\/mail.google.com\//)
    await parent.locator('article').first().getByLabel('Driver').selectOption(dad.id)
    await fits(parent)
    await parent.getByRole('button',{name:'Review change'}).click()
    await parent.getByText(/New pickup · .*12:00 PM/).waitFor()
    await capture(parent.locator('article').first(),'review')
    await parent.getByRole('button',{name:'Update pickup and ask ParentTwo'}).click()
    await parent.getByText('Waiting for ParentTwo to confirm.').waitFor()
    const driver=await view(dad)
    const student=await view(kid)
    await driver.locator('article').filter({hasText:'Can you make this pickup?'}).getByText('Harbor Elementary',{exact:true}).waitFor()
    await student.getByText('Waiting for ParentTwo to confirm.').waitFor()
    for(const page of [driver,student]){
      assert.doesNotMatch(await page.locator('body').innerText(),/private memo|School office/)
      await fits(page)
    }
    assert.equal(await student.getByRole('button',{name:'I can drive'}).count(),0)
    await capture(driver.locator('article').filter({hasText:'Can you make this pickup?'}),'driver')
    await driver.getByRole('button',{name:'I can drive'}).click()
    await driver.getByText('ParentTwo confirmed pickup.').waitFor()
    for(const page of [parent,student]){
      await page.evaluate(()=>window.dispatchEvent(new Event('pepper:pickup')))
      await page.getByText('ParentTwo confirmed pickup.').waitFor()
      await fits(page)
    }
    await student.getByRole('button',{name:'Got it'}).click()
    await student.getByText('ParentTwo confirmed pickup.').waitFor({state:'detached'})
    await parent.evaluate(()=>window.dispatchEvent(new Event('pepper:pickup')))
    const changed=parent.locator('article').filter({hasText:'ParentTwo confirmed pickup.'})
    await changed.getByText('Family updates').click()
    await changed.getByText('StudentOne · Acknowledged').waitFor()
    await changed.getByText('ParentTwo · Confirmed as driver').waitFor()
    await capture(changed,'confirmed')
    const reopened=await view(dad)
    await reopened.getByText('ParentTwo confirmed pickup.').waitFor()
  } finally { await browser.close() }
}
