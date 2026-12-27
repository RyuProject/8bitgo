import type { ReactNode } from 'react'
import searchIcon from '@/assets/ui/profile/account-figma/search.svg'
import './ProfileListCard.css'

/** 标题区与列表分开，列表较长时也能保留清晰的边界。 */
export function ProfileListCard({
  title,
  description,
  children,
}: {
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section className="profile-list-card">
      <header className="profile-list-card-heading">
        <h3>{title}</h3>
        <p>{description}</p>
      </header>
      <ul className="profile-list-card-rows">{children}</ul>
    </section>
  )
}

export function ProfileListRow({
  title,
  description,
  leading,
  action,
}: {
  title: string
  description: string
  leading?: ReactNode
  action?: ReactNode
}) {
  return (
    <li className="profile-list-card-row">
      <div className="profile-list-card-details">
        {leading}
        <div className="profile-list-card-copy">
          <p>{title}</p>
          <p>{description}</p>
        </div>
      </div>
      {action && <div className="profile-list-card-action">{action}</div>}
    </li>
  )
}

/** 仅用于列表前的搜索图形装饰，交互控件由使用方提供。 */
export function ProfileListSearchMark() {
  return (
    <span className="profile-list-search-mark" aria-hidden="true">
      <span><img src={searchIcon} alt="" /></span>
    </span>
  )
}
