import { BriefForm } from './BriefForm'
import { AssetsPanel } from './AssetsPanel'
import { DeploymentPicker } from './DeploymentPicker'

export function BriefPane() {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4 p-5">
      <BriefForm />
      <AssetsPanel />
      <DeploymentPicker />
    </div>
  )
}
